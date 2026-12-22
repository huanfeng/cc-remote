package server

import (
	"cc-remote/internal/engine"
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"strings"
	"time"

	"cc-remote/internal/agy"
	"cc-remote/internal/claude"
	"cc-remote/internal/codex"
	"cc-remote/internal/i18n"
	"cc-remote/internal/netproxy"
	"cc-remote/internal/store"
)

// Managed sessions keep one Claude process running between turns.
//
// Web messages are written to Claude as they arrive (one writer per session
// keeps several clients in order); Claude queues those sent during a turn and
// merges them into its next turn. Each turn starts by echoing the messages it
// handles, so a message is "waiting" until its echo and is recorded in the
// history then. A session is busy (s.runs holds an execution, status
// "running") while Claude is in a turn (ours, or one it started itself, e.g.
// to report a finished background agent), while sent messages wait for their
// echo, or while an approval request is open.

// ProcessStarter launches a long-lived engine process.
type ProcessStarter = engine.Starter

const (
	maxQueuedMessages = 5
	// An idle process without background tasks exits after Server.idleTimeout
	// (default processIdleTimeout); the next message resumes it in a new one.
	processIdleTimeout = 30 * time.Minute
	// A turn that has not ended this long after "stop" is ended by closing
	// the process; pressing stop again does so at once.
	interruptGrace = 15 * time.Second
)

// launchKey is what a running process was started with; a difference makes
// the next message restart it with --resume.
type launchKey struct {
	claudeID, permissionMode, model, effort, profile string
}

// outgoing is a web message waiting to be written to Claude.
type outgoing struct {
	store.QueuedMessage
	prompt   string
	deferred bool // hold at the host until the preceding task ends
	recorded bool // already in the history (sent with nothing ahead of it); never listed as queued
	now      bool // "send now" from the queue: read at the next tool boundary, which is brought forward
}

type sessionRuntime struct {
	id       string
	provider string
	token    string // bridge credential of this process
	key      launchKey
	proc     engine.Process // nil while starting; set before ready is closed
	ready    chan struct{}

	uncertain []store.QueuedMessage // delivery warnings, never scheduled or counted as busy
	sent      []outgoing            // accepted, not yet echoed by Claude (oldest first)
	unwritten int                   // trailing entries of sent the writer has not written
	writing   bool                  // the writer goroutine runs
	turn      bool                  // Claude is in a turn
	steering  bool                  // a Codex turn/steer acknowledgement is pending
	early     *outgoing             // recorded on a turn's first output, before its echo (slash commands)
	approvals int                   // open bridge requests
	titled    bool                  // a title was already requested for this session

	run     *execution
	release context.CancelFunc // cancels run.ctx without ending the process
	// outcome of the latest turn: "completed", "interrupted" or "failed".
	outcome      string
	interrupting bool
	stopping     bool // detached and being closed; its exit is expected
	idleSince    time.Time
	live         *store.LiveStatus
}

func defaultProcessStarter(cfg Config) ProcessStarter {
	if cfg.Runner != nil {
		return runnerStarter(cfg.Runner)
	}
	if os.Getenv("CC_REMOTE_ONESHOT") == "1" {
		return runnerStarter(claude.Run) // one "claude -p" per turn, the pre-0.3 behaviour
	}
	return func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) {
		return claude.StartProcess(o, h)
	}
}

// launchEngine fills in what differs per engine (executable, config directory)
// and returns the starter for it. Tests replace the starters through Config.
func (s *Server) launchEngine(provider string, opts *claude.Options) ProcessStarter {
	switch provider {
	case engine.Codex:
		opts.Executable, opts.ConfigDir = s.cfg.CodexExecutable, s.cfg.CodexConfigDir
		if s.cfg.StartCodexProcess != nil {
			return s.cfg.StartCodexProcess
		}
		return func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) { return codex.StartProcess(o, h) }
	case engine.Agy:
		opts.Executable, opts.ConfigDir = s.cfg.AgyExecutable, ""
		if s.cfg.StartAgyProcess != nil {
			return s.cfg.StartAgyProcess
		}
		return func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) { return agy.StartProcess(o, h) }
	}
	return s.startProcess
}

// runtimeLocked returns the session's runtime, starting a process when none
// runs. An idle process started with other settings is replaced; one with
// background tasks is kept so they are not killed (the settings apply once
// it has been idle long enough to be reaped).
func (s *Server) runtimeLocked(x store.Session) *sessionRuntime {
	opts := claude.Options{Provider: x.Provider, Executable: s.cfg.ClaudeExecutable, HostExecutable: s.cfg.HostExecutable, SessionID: x.ClaudeSessionID, Cwd: x.Cwd, Resume: x.Resume, BridgeURL: s.cfg.BridgeURL, ConfigDir: s.cfg.ClaudeConfigEnv}
	starter := s.launchEngine(x.Provider, &opts)
	p := s.effectivePreferences(x)
	opts.PermissionMode, opts.Model, opts.Effort = p.PermissionMode, p.Model, p.Effort
	profileErr := s.profileOptions(x, &opts)
	if profileErr != nil {
		starter = func(claude.Options, claude.ProcessHooks) (engine.Process, error) { return nil, profileErr }
	}
	// An OAuth snapshot holds no token or address, so changing either must
	// still change the key or the old process keeps running with the old ones.
	key := launchKey{x.ClaudeSessionID, opts.PermissionMode, opts.Model, opts.Effort, x.ProfileJSON + tokenFingerprint(oauthLogin(opts.ProfileEnv).Key(), profileErr)}
	if strings.HasPrefix(x.ProfileID, localSupplierPrefix) {
		// Local snapshots contain no credentials: include resolved connection settings
		// so edits and removals restart the process at the next safe launch.
		resolved, _ := json.Marshal(struct {
			Env    map[string]string
			Config map[string]any
		}{opts.ProfileEnv, opts.ConfigOverrides})
		key.profile += tokenFingerprint(string(resolved), profileErr)
	}
	// So does a changed proxy: a process keeps the environment it started with.
	key.profile += tokenFingerprint(netproxy.Current().Key(), nil)
	if rt := s.procs[x.ID]; rt != nil {
		if engine.Caps(x.Provider).LiveConfigure && rt.key.claudeID == key.claudeID && rt.key.permissionMode == key.permissionMode && rt.key.profile == key.profile {
			if proc, ok := rt.proc.(engine.Configurer); ok {
				proc.Configure(opts.Model, opts.Effort)
				rt.key.model, rt.key.effort = key.model, key.effort
			}
		}
		if rt.key == key || rt.run != nil || rt.proc == nil || rt.proc.BackgroundTasks() > 0 {
			return rt
		}
		s.closeAsync(s.detachLocked(x.ID))
	}
	rt := &sessionRuntime{id: x.ID, provider: x.Provider, token: store.ID() + store.ID(), key: key, ready: make(chan struct{}), outcome: "completed", idleSince: time.Now()}
	opts.BridgeToken = rt.token
	s.procs[x.ID] = rt
	var releaseAccount func()
	if opts.CodexAccount {
		releaseAccount = s.holdCodexAccountLocked(x.ProfileID)
	}
	hooks := claude.ProcessHooks{
		Event:  func(e claude.Event) error { return s.processEvent(rt, e) },
		Replay: func(content string) { s.replay(rt, content) },
		Result: func(err error, _ bool) { s.result(rt, err) },
		Exit:   func(err error) { s.processExit(rt, err) },
	}
	// Starting can take seconds (Windows, antivirus); it runs outside s.mu and
	// messages queue meanwhile.
	go func() {
		if releaseAccount != nil {
			defer releaseAccount()
		}
		proc, err := starter(opts, hooks)
		s.mu.Lock()
		rt.proc = proc
		close(rt.ready)
		if err != nil {
			s.mu.Unlock()
			s.processExit(rt, i18n.Errorf("Could not start %s: %w", "无法启动 %s：%w", providerName(x.Provider), err))
			return
		}
		detached := rt.stopping
		if !detached {
			// Overrides may have been saved while the CLI was still starting.
			// Apply the latest next-turn settings before draining queued messages.
			if engine.Caps(x.Provider).LiveConfigure {
				if configurable, ok := proc.(engine.Configurer); ok {
					if latest, getErr := s.store.Get(x.ID); getErr == nil && latest.ProfileJSON == x.ProfileJSON {
						p := s.effectivePreferences(latest)
						o := claude.Options{Model: p.Model, Effort: p.Effort}
						if s.profileOptions(latest, &o) == nil {
							configurable.Configure(o.Model, o.Effort)
						}
					}
				}
			}
			s.writeLocked(rt)
		}
		s.mu.Unlock()
		if detached {
			proc.Close()
		}
		if releaseAccount != nil {
			<-proc.Done()
		}
	}()
	return rt
}

func (s *Server) processEvent(rt *sessionRuntime, e claude.Event) error {
	if e.Kind == "title" {
		// A title the engine itself chose; a name set by hand is kept.
		return s.store.SetTitle(rt.id, e.Text)
	}
	if rt.provider != engine.Claude && (e.Kind == "session" || e.Kind == "status") {
		s.mu.Lock()
		if s.procs[rt.id] != rt || rt.stopping {
			s.mu.Unlock()
			return nil
		}
		var state struct {
			Subtype        string `json:"subtype"`
			Model          string `json:"model"`
			ModelID        string `json:"modelId"`
			Effort         string `json:"effort"`
			PermissionMode string `json:"permissionMode"`
			TokenUsage     *struct {
				Last struct {
					TotalTokens int `json:"totalTokens"`
				} `json:"last"`
				ModelContextWindow int `json:"modelContextWindow"`
			} `json:"tokenUsage"`
		}
		if json.Unmarshal(e.Payload, &state) == nil {
			if rt.live == nil {
				rt.live = &store.LiveStatus{}
			}
			if e.Kind == "session" || state.Subtype == "configuration" {
				rt.live.Model, rt.live.ModelID, rt.live.Effort = state.Model, state.ModelID, state.Effort
				if state.PermissionMode != "" {
					rt.live.PermissionMode = state.PermissionMode
				}
			}
			if usage := state.TokenUsage; usage != nil {
				rt.live.ContextTokens, rt.live.ContextSize = usage.Last.TotalTokens, usage.ModelContextWindow
				rt.live.ContextPercent = 0
				if usage.ModelContextWindow > 0 {
					rt.live.ContextPercent = float64(usage.Last.TotalTokens) / float64(usage.ModelContextWindow) * 100
				}
			}
		}
		s.mu.Unlock()
	}
	if rt.provider == engine.Claude && e.Kind == "session" {
		// Claude reports the model it resolved at start; nothing else in init is
		// a setting the web can compare against.
		var init struct {
			Model string `json:"model"`
		}
		if json.Unmarshal(e.Payload, &init) == nil && init.Model != "" {
			s.mu.Lock()
			if s.procs[rt.id] == rt && !rt.stopping {
				if rt.live == nil {
					rt.live = &store.LiveStatus{}
				}
				rt.live.ModelID = init.Model
			}
			s.mu.Unlock()
		}
	}
	if e.Kind == "session" {
		var native struct {
			SessionID string `json:"session_id"`
			Provider  string `json:"provider"`
		}
		if json.Unmarshal(e.Payload, &native) == nil && native.Provider != engine.Claude && native.Provider == rt.provider && native.SessionID != "" {
			s.mu.Lock()
			if s.procs[rt.id] != rt || rt.stopping {
				s.mu.Unlock()
				return nil
			}
			err := s.store.SetClaudeID(rt.id, native.SessionID)
			if err == nil {
				rt.key.claudeID = native.SessionID
			}
			s.mu.Unlock()
			if err != nil {
				return err
			}
		}
	}
	// A subagent's output belongs to its Agent call, not to a turn: a
	// background agent keeps working after the turn that started it ended.
	if e.Parent == "" && e.Kind != "session" && e.Kind != "status" && e.Kind != "result" {
		s.mu.Lock()
		s.turnOutputLocked(rt)
		s.mu.Unlock()
	}
	if e.Kind == "session" || e.Kind == "result" {
		if err := s.store.SetResume(rt.id); err != nil {
			return err
		}
	}
	_, err := s.store.Append(rt.id, e.Kind, e.Text, e.Payload)
	if err == nil && e.Kind == "result" && e.Parent == "" && rt.provider == engine.Claude {
		s.autoTitle(rt)
	}
	return err
}

// turnOutputLocked notes output: without a turn it starts one, either for our
// oldest written message (a slash command, echoed only after its output; it
// is recorded now so the history keeps the order) or one Claude started.
func (s *Server) turnOutputLocked(rt *sessionRuntime) {
	if rt.turn {
		return
	}
	rt.turn = true
	if written := len(rt.sent) - rt.unwritten; written > 0 {
		m := rt.sent[0]
		rt.sent = rt.sent[1:]
		rt.early = &m
		if !m.recorded {
			s.recordLocked(rt, m)
		}
		return
	}
	if !rt.stopping {
		s.busyLocked(rt)
	}
}

func (s *Server) recordLocked(rt *sessionRuntime, m outgoing) bool {
	if _, e := s.store.Append(rt.id, "user", m.Text, m.Payload); e != nil {
		log.Printf("save message: %v", e)
		return false
	}
	return true
}

// queuedMessages lists messages Claude has not started yet, for the web.
func (rt *sessionRuntime) queuedMessages() []store.QueuedMessage {
	out := make([]store.QueuedMessage, 0, len(rt.sent)+len(rt.uncertain))
	for i, m := range rt.sent {
		if m.recorded {
			continue
		}
		q := m.QueuedMessage
		q.Editable = m.deferred && i >= len(rt.sent)-rt.unwritten && m.Delivery == ""
		q.CanSendNow = q.Editable && rt.turn && rt.approvals == 0 && !rt.steering && (rt.provider == engine.Claude || len(m.Payload) == 0)
		// Stopping first also works with an open approval (it is denied), but not
		// while a stop is already under way: a second stop ends the process.
		q.CanInterrupt = q.Editable && rt.turn && !rt.steering && !rt.interrupting && !rt.stopping && rt.proc != nil && rt.provider == engine.Claude
		out = append(out, q)
	}
	return append(out, rt.uncertain...)
}

// enqueueLocked accepts a web message; it reports whether it waits behind other work.
func (s *Server) enqueueLocked(rt *sessionRuntime, m outgoing) bool {
	waiting := rt.turn || len(rt.sent) > 0 || rt.proc == nil
	// Nothing ahead of it: it is a plain send, not a queued message. It enters the
	// conversation now instead of sitting in the queue until Claude echoes it.
	if !rt.turn && len(rt.sent) == 0 && !rt.steering && rt.approvals == 0 {
		m.deferred = false
		if !m.recorded {
			m.recorded = s.recordLocked(rt, m)
		}
	}
	rt.sent = append(rt.sent, m)
	rt.unwritten++
	s.busyLocked(rt)
	s.writeLocked(rt)
	return waiting
}

// writeLocked starts the session's writer, which writes accepted messages in
// order outside s.mu (the pipe can block while Claude's output waits for the
// reader). One writer per session serializes messages from several clients.
func (s *Server) writeLocked(rt *sessionRuntime) {
	if rt.writing || rt.proc == nil || rt.stopping || rt.unwritten == 0 {
		return
	}
	rt.writing = true
	proc := rt.proc
	go func() {
		for {
			s.mu.Lock()
			if rt.unwritten == 0 || rt.stopping {
				rt.writing = false
				s.mu.Unlock()
				return
			}
			m := rt.sent[len(rt.sent)-rt.unwritten]
			if m.deferred && (rt.turn || len(rt.sent)-rt.unwritten > 0 || rt.steering || m.Delivery != "") {
				rt.writing = false
				s.mu.Unlock()
				return
			}
			rt.unwritten--
			s.mu.Unlock()
			send := proc.Send
			if now, ok := proc.(engine.NowSender); ok && m.now {
				send = now.SendNow
			}
			if err := send(m.prompt); err != nil {
				log.Printf("send to Claude (%s): %v", rt.id, err) // the process is gone; Exit settles
				s.mu.Lock()
				rt.writing = false
				s.mu.Unlock()
				return
			}
		}
	}()
}

// replay records the messages a turn starts with. Claude echoes messages that
// queued up during a turn merged, joined by newlines.
func (s *Server) replay(rt *sessionRuntime, content string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rt.turn = true
	if early := rt.early; early != nil {
		rt.early = nil
		if strings.TrimSpace(content) == strings.TrimSpace(early.prompt) {
			return // already recorded on the turn's first output
		}
	}
	written := rt.sent[:len(rt.sent)-rt.unwritten]
	n := replayCount(written, content)
	for _, m := range written[:n] {
		if !m.recorded {
			s.recordLocked(rt, m)
		}
	}
	rt.sent = rt.sent[n:]
}

// replayCount says how many of the oldest written messages an echo covers.
func replayCount(written []outgoing, content string) int {
	joined := ""
	for i, m := range written {
		if i == 0 {
			joined = m.prompt
		} else {
			joined += "\n" + m.prompt
		}
		if joined == content {
			return i + 1
		}
	}
	// Not an exact join: take the leading messages found in it, in order.
	n, at := 0, 0
	for _, m := range written {
		p := strings.TrimSpace(m.prompt)
		i := strings.Index(content[at:], p)
		if i < 0 {
			break
		}
		n, at = n+1, at+i+len(p)
	}
	if n == 0 && len(written) > 0 {
		n = 1
	}
	return n
}

func (s *Server) result(rt *sessionRuntime, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rt.turn, rt.early = false, nil
	s.recordOutcomeLocked(rt, err)
	s.writeLocked(rt)
	s.settleLocked(rt)
}

// busyLocked starts an execution for the session if none is running.
func (s *Server) busyLocked(rt *sessionRuntime) {
	if rt.run != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	run := &execution{ctx: ctx, sessionID: rt.id, token: rt.token, done: make(chan struct{})}
	run.cancel = func() { // ends the session's process; used by delete and shutdown
		cancel()
		go s.terminate(rt)
	}
	run.interrupt = func() { s.interruptLocked(rt) }
	rt.run, rt.release, rt.outcome = run, cancel, "completed"
	s.runs[rt.id] = run
	if err := s.store.SetStatus(rt.id, "running"); err != nil {
		log.Printf("save status: %v", err)
	}
}

// settleLocked ends the execution once nothing is left to do.
func (s *Server) settleLocked(rt *sessionRuntime) {
	if rt.run == nil || rt.turn || rt.steering || rt.approvals > 0 || (len(rt.sent) > 0 && !rt.stopping) {
		return
	}
	if s.runs[rt.id] != rt.run {
		// A process exit can remove the runtime while a steer acknowledgement
		// is pending. A replacement execution owns status and approvals now.
		run := rt.run
		rt.run = nil
		rt.release()
		close(run.done)
		return
	}
	status := rt.outcome
	if rt.interrupting {
		status = "interrupted"
	}
	run := rt.run
	rt.run, rt.idleSince, rt.interrupting = nil, time.Now(), false
	for rid, p := range s.requests {
		if p.sessionID == rt.id && p.connection == nil {
			if e := s.store.Resolve(rid, "expired"); e != nil {
				log.Printf("expire: %v", e)
			}
			delete(s.requests, rid)
		}
	}
	if e := s.store.SetStatus(rt.id, status); e != nil {
		log.Printf("save status: %v", e)
	}
	if _, e := s.store.Append(rt.id, "status", status, nil); e != nil {
		log.Printf("save status event: %v", e)
	}
	if s.runs[rt.id] == run {
		delete(s.runs, rt.id)
	}
	rt.release() // open bridge calls of this execution see it ended
	close(run.done)
}

// recordOutcomeLocked sets the outcome of a finished turn (or of the process
// ending); errors that interrupt or close caused are expected, others are saved.
func (s *Server) recordOutcomeLocked(rt *sessionRuntime, err error) {
	switch {
	case rt.interrupting || rt.stopping: // an interrupted turn may still report success
		rt.outcome, rt.interrupting = "interrupted", false
	case err == nil:
		rt.outcome = "completed"
	default:
		rt.outcome = "failed"
		if _, e := s.store.Append(rt.id, "error", err.Error(), nil); e != nil {
			log.Printf("save execution error: %v", e)
		}
	}
}

func (s *Server) processExit(rt *sessionRuntime, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.procs[rt.id] == rt {
		delete(s.procs, rt.id)
	}
	// Idle runtimes can still carry an uncertain-delivery notice.
	s.preserveQueueWarningsLocked(rt)
	if rt.run == nil {
		return
	}
	if err == nil && !rt.stopping {
		err = i18n.Errorf("%s exited", "%s 已退出", providerName(rt.provider))
	}
	unsent := rt.sent
	rt.sent, rt.unwritten = nil, 0
	s.recordOutcomeLocked(rt, err)
	if rt.stopping {
		rt.outcome = "interrupted"
	}
	notRun, unknown := 0, 0
	for _, m := range unsent { // preserve without scheduling again
		payload := m.Payload
		if m.Delivery != "" {
			payload = queueDeliveryPayload(payload, "unknown")
			unknown++
		} else {
			notRun++
		}
		if m.recorded {
			continue
		}
		if _, e := s.store.Append(rt.id, "user", m.Text, payload); e != nil {
			log.Printf("save message: %v", e)
		}
	}

	if notRun > 0 {
		if _, e := s.store.Append(rt.id, "error", i18n.Current().F("%s exited; the queued messages above did not run, send them again.", "%s 已退出，以上排队消息未执行，请重新发送。", providerName(rt.provider)), nil); e != nil {
			log.Printf("save execution error: %v", e)
		}
	}
	if unknown > 0 {
		_, _ = s.store.Append(rt.id, "error", i18n.T("An additional instruction's delivery is unknown after the process exited; it will not be resent automatically.", "进程退出，一条追加指令的送达状态未知，不会自动重复发送。"), nil)
	}

	rt.turn, rt.early, rt.approvals, rt.stopping = false, nil, 0, true
	s.settleLocked(rt)
}

// interruptLocked stops the running turn without ending the process; queued
// messages run afterwards. Open approvals are denied: Claude abandons the tool
// call anyway. A second stop, or a turn still running after interruptGrace,
// ends the process.
func (s *Server) interruptLocked(rt *sessionRuntime) {
	if !rt.turn && len(rt.sent) == 0 && rt.approvals == 0 {
		return // nothing runs
	}
	if rt.interrupting {
		go s.terminate(rt)
		return
	}
	rt.interrupting = true
	for rid, p := range s.requests {
		if p.sessionID == rt.id && p.connection == nil {
			select {
			case p.channel <- answer{Decision: "deny"}:
			default:
			}
			if e := s.store.Resolve(rid, "expired"); e != nil {
				log.Printf("expire: %v", e)
			}
			delete(s.requests, rid)
		}
	}
	run := rt.run
	time.AfterFunc(interruptGrace, func() {
		s.mu.Lock()
		stuck := rt.run == run && run != nil && rt.interrupting
		s.mu.Unlock()
		if stuck {
			s.terminate(rt)
		}
	})
	if proc := rt.proc; proc != nil {
		go func() {
			if err := proc.Interrupt(); err != nil {
				log.Printf("interrupt %s: %v", rt.id, err)
			}
		}()
	}
}

// detachLocked removes the session's runtime so nothing new is sent to it;
// the caller closes it outside s.mu.
func (s *Server) detachLocked(id string) *sessionRuntime {
	rt := s.procs[id]
	if rt == nil {
		return nil
	}
	delete(s.procs, id)
	rt.stopping = true
	return rt
}

// closeRuntime ends a detached runtime's process and waits for it.
func closeRuntime(rt *sessionRuntime) {
	if rt == nil {
		return
	}
	<-rt.ready
	if rt.proc != nil {
		rt.proc.Close()
	}
}

// closeAsync closes a detached runtime in the background; shutdown waits for it.
func (s *Server) closeAsync(rt *sessionRuntime) {
	if rt == nil {
		return
	}
	s.closers.Add(1)
	go func() {
		defer s.closers.Done()
		closeRuntime(rt)
	}()
}

// terminate ends rt's process if it is still the session's (stop, delete, shutdown).
func (s *Server) terminate(rt *sessionRuntime) {
	s.mu.Lock()
	if s.procs[rt.id] == rt {
		s.detachLocked(rt.id)
	}
	rt.stopping = true
	s.mu.Unlock()
	closeRuntime(rt)
}

// reapIdle checks every interval for processes idle longer than s.idleTimeout
// with no background task left and closes them, until stop is closed.
func (s *Server) reapIdle(stop <-chan struct{}, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
		}
		var idle []*sessionRuntime
		s.mu.Lock()
		for id, rt := range s.procs {
			if rt.run == nil && rt.proc != nil && time.Since(rt.idleSince) > s.idleTimeout && rt.proc.BackgroundTasks() == 0 {
				idle = append(idle, s.detachLocked(id)) // detached under s.mu: no message can slip in
			}
		}
		s.mu.Unlock()
		for _, rt := range idle {
			closeRuntime(rt)
		}
	}
}

// closeProcesses ends every session process (host shutdown): running turns
// are interrupted first so tools stop before the grace period.
func (s *Server) closeProcesses(ctx context.Context) error {
	s.mu.Lock()
	for id, rt := range s.procs {
		if rt.run != nil && rt.proc != nil {
			proc := rt.proc
			go func() { _ = proc.Interrupt() }()
		}
		s.closeAsync(s.detachLocked(id))
	}
	s.mu.Unlock()
	done := make(chan struct{})
	go func() { s.closers.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return errors.New("waiting for Claude processes to exit")
	}
}

// bridgeRuntimeLocked finds the process a bridge token belongs to and keeps
// the session busy while the request is open, also between turns (background
// agents ask for approval after the turn that started them ended).
func (s *Server) bridgeRuntimeLocked(token string) *sessionRuntime {
	for _, rt := range s.procs {
		if equalToken(token, rt.token) {
			rt.approvals++
			s.busyLocked(rt)
			return rt
		}
	}
	return nil
}

func (s *Server) bridgeDoneLocked(rt *sessionRuntime) {
	if rt.approvals > 0 {
		rt.approvals--
	}
	s.settleLocked(rt)
}
