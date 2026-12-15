package engine

import "encoding/json"

// Shared by every engine adapter: the options a process is started with, the
// events it emits and the callbacks it reports through. They used to live in
// the claude package and are still available there as aliases.

type Event struct {
	CreatedAt string          `json:"createdAt,omitempty"`
	Kind      string          `json:"kind"`
	Text      string          `json:"text,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
	// Parent is the Agent tool call whose subagent produced this event; the
	// payload carries it too (parent_tool_use_id) for the web to nest it.
	Parent string `json:"-"`
	// NativeAnchor is a provider's inclusive history boundary. The parent is
	// the boundary to use before the message, with an empty known parent at
	// the beginning of the conversation.
	NativeAnchor       string `json:"-"`
	NativeParentAnchor string `json:"-"`
	NativeParentKnown  bool   `json:"-"`
}

type Options struct {
	ProfileName                                                                            string
	ProfileEnv                                                                             map[string]string
	ConfigOverrides                                                                        map[string]any
	ModelProvider                                                                          string
	CodexAccount                                                                           bool
	Provider                                                                               string
	Executable, SessionID, Cwd, Message, BridgeURL, BridgeToken, HostExecutable, ConfigDir string
	Resume                                                                                 bool
	// Empty values pass nothing, leaving Claude's own settings in charge.
	PermissionMode, Model, Effort string
}

// ProcessHooks receive what a long-lived engine process reports. Callbacks run
// on the process reader goroutine, one at a time and in stream order.
type ProcessHooks struct {
	// Event receives every parsed event; an error stops the process.
	Event func(Event) error
	// Replay receives the user message a turn starts with, as Claude echoes it
	// (--replay-user-messages). Messages that queued up while a turn ran are
	// merged into one turn and echoed together, joined by newlines. Slash
	// commands are echoed after their output.
	Replay func(content string)
	// Result reports the end of a turn: err is nil on success, origin is set
	// for turns Claude started itself (e.g. reporting a background agent).
	Result func(err error, origin bool)
	// Exit reports that the process ended.
	Exit func(error)
}

// Process is a running engine session kept alive between turns. Every engine
// adapter implements it; features only some engines have are separate
// interfaces below and are found by type assertion (see Caps).
type Process interface {
	Send(text string) error
	Interrupt() error
	BackgroundTasks() int
	HasTask(id string) bool
	Close()
	Done() <-chan struct{}
}

// Starter launches an engine process.
type Starter func(Options, ProcessHooks) (Process, error)

// Steerer is implemented by processes that can append input to a running turn.
type Steerer interface{ Steer(text string) error }

// NowSender is implemented by processes that can deliver a message into the
// running turn straight away without ending it (Claude Code: the message is
// read at the next tool boundary, which SendNow brings forward).
type NowSender interface{ SendNow(text string) error }

// Configurer is implemented by processes that apply a model and effort change
// without restarting.
type Configurer interface{ Configure(model, effort string) }
