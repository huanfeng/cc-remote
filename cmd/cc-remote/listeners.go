package main

import (
	"io"
	"log"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/i18n"
	"cc-remote/internal/listen"
)

// listenerSet serves the public listeners of one http.Server and lets a
// reload ("service config --listen") change them while the host runs.
type listenerSet struct {
	srv  *http.Server
	errs chan<- error
	// keep is the loopback address the attach command points at. A reload that
	// leaves it out keeps it bound until the host restarts.
	keep string
	// changed is told the bound addresses whenever they change.
	changed func([]string)

	mu     sync.Mutex
	order  []string                  // resolved addresses, in configured order
	active map[string]*trackListener // by resolved address
	// missing are configured addresses this machine does not have right now (a
	// VPN that is down); retry binds them once they appear.
	missing    []string
	srvStarted bool
	closed     bool // while serving: bind nothing more
}

func newListenerSet(srv *http.Server, errs chan<- error) *listenerSet {
	return &listenerSet{srv: srv, errs: errs, active: map[string]*trackListener{}}
}

// listen binds addr without serving it yet.
func listenOn(addr string) (*trackListener, error) {
	l, err := listen.Listen(addr)
	if err != nil {
		return nil, i18n.Errorf("listen on %s: %w", "监听 %s 失败：%w", addr, err)
	}
	return &trackListener{Listener: l, conns: &connSet{conns: map[*trackConn]struct{}{}}}, nil
}

// bindAll binds every address at the start, or none. One this machine does not
// have yet is left to retry, as long as another address works.
func (s *listenerSet) bindAll(addrs []string) error {
	var absent error
	var missing []string
	for _, addr := range addrs {
		l, err := listenOn(addr)
		if listen.NotAvailable(err) && !listen.IsLoopback(addr) {
			absent = err
			missing = append(missing, addr)
			continue
		}
		if err != nil {
			s.reset()
			return err
		}
		s.add(addr, l)
	}
	if len(s.bound()) == 0 {
		return absent
	}
	s.mu.Lock()
	s.missing = missing
	s.mu.Unlock()
	for _, addr := range missing {
		log.Printf("WARNING: this machine does not have %s right now; listening there once it does", addr)
	}
	return nil
}

func (s *listenerSet) reset() {
	s.closeAll()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.order, s.active = nil, map[string]*trackListener{}
}

// missingPoll is how often retry looks for missing addresses.
var missingPoll = 10 * time.Second

// retry binds missing addresses as they appear, until stop is closed.
func (s *listenerSet) retry(stop <-chan struct{}) {
	tick := time.NewTicker(missingPoll)
	defer tick.Stop()
	for {
		select {
		case <-stop:
			return
		case <-tick.C:
			s.bindMissing()
		}
	}
}

func (s *listenerSet) bindMissing() {
	s.mu.Lock()
	var opened []string
	if !s.closed {
		s.missing = slices.DeleteFunc(s.missing, func(addr string) bool {
			l, err := listenOn(addr)
			if err != nil {
				return false
			}
			s.order = append(s.order, addr)
			s.active[addr] = l
			s.serveLocked(addr, l)
			opened = append(opened, addr)
			return true
		})
	}
	s.mu.Unlock()
	if len(opened) > 0 {
		log.Printf("Now also listening at %s", strings.Join(opened, ", "))
		warnExposure(opened)
		s.notify()
	}
}

func (s *listenerSet) notify() {
	if s.changed != nil {
		s.changed(s.bound())
	}
}

// add records a bound listener; serve starts them.
func (s *listenerSet) add(addr string, l *trackListener) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.order = append(s.order, addr)
	s.active[addr] = l
}

func (s *listenerSet) serve() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.srvStarted = true
	for _, addr := range s.order {
		s.serveLocked(addr, s.active[addr])
	}
}

// serveLocked serves l; an error is reported unless a reload removed l.
func (s *listenerSet) serveLocked(addr string, l *trackListener) {
	go func() {
		err := s.srv.Serve(l)
		s.mu.Lock()
		current := s.active[addr] == l
		s.mu.Unlock()
		if current {
			select {
			case s.errs <- err:
			default:
			}
		}
	}()
}

// listeners returns the bound listeners in configured order.
func (s *listenerSet) listeners() []net.Listener {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]net.Listener, 0, len(s.order))
	for _, addr := range s.order {
		out = append(out, s.active[addr])
	}
	return out
}

func (s *listenerSet) bound() []string {
	var out []string
	for _, l := range s.listeners() {
		out = append(out, l.Addr().String())
	}
	return out
}

// usesPort reports whether a bound address has port.
func (s *listenerSet) usesPort(port int) bool {
	return slices.ContainsFunc(s.bound(), func(addr string) bool {
		_, p, _ := net.SplitHostPort(addr)
		return p == strconv.Itoa(port)
	})
}

// closeAll closes every listener (the server's Shutdown closes them too).
func (s *listenerSet) closeAll() {
	s.mu.Lock()
	s.closed = s.srvStarted
	s.mu.Unlock()
	for _, l := range s.listeners() {
		l.Close()
	}
}

// connGrace is how long connections through a removed address stay open, so
// the reply to the reload that removed it still goes out.
var connGrace = time.Second

// conflicts reports whether a and b cannot be bound together: the same port
// with a wildcard on either side that includes the other.
func conflicts(a, b string) bool {
	return listen.Covers(a, b) || listen.Covers(b, a)
}

// keepsLocal reports whether addrs still include the keep address.
func (s *listenerSet) keepsLocal(addrs []string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.keepsLocalLocked(addrs)
}

func (s *listenerSet) keepsLocalLocked(addrs []string) bool {
	return s.keep == "" || slices.ContainsFunc(addrs, func(a string) bool {
		l := s.active[a]
		return a == s.keep || listen.Covers(a, s.keep) || l != nil && l.Addr().String() == s.keep
	})
}

// taken returns the first of the addresses another program answers at. Only
// ports this host does not use yet are asked, or it would find itself.
func (s *listenerSet) taken(addrs []string) string {
	own := map[string]bool{}
	for addr := range s.active {
		_, port, _ := net.SplitHostPort(addr)
		own[port] = true
	}
	found := make([]bool, len(addrs))
	var wg sync.WaitGroup
	for i, addr := range addrs {
		if _, port, _ := net.SplitHostPort(addr); !own[port] {
			wg.Go(func() { found[i] = listen.Answers(addr) })
		}
	}
	wg.Wait()
	if i := slices.Index(found, true); i >= 0 {
		return addrs[i]
	}
	return ""
}

// apply makes the resolved addresses the bound set, plus keep. A removed
// listener that conflicts with a new address closes first; the others close,
// with their connections, once every new address is bound. When a bind fails
// nothing else changes and the conflicting listeners are bound again.
func (s *listenerSet) apply(addrs []string) ([]string, error) {
	bound, err := s.change(addrs)
	s.notify()
	return bound, err
}

func (s *listenerSet) change(addrs []string) ([]string, error) {
	s.mu.Lock()
	if !s.keepsLocalLocked(addrs) {
		addrs = append(slices.Clone(addrs), s.keep)
	}
	var removed, added []string
	for _, addr := range s.order {
		if !slices.Contains(addrs, addr) {
			removed = append(removed, addr)
		}
	}
	for _, addr := range addrs {
		if s.active[addr] == nil && !slices.Contains(added, addr) {
			added = append(added, addr)
		}
	}
	if addr := s.taken(added); addr != "" {
		s.mu.Unlock()
		return s.bound(), i18n.Errorf("%s is already in use by another program", "%s 已被其它程序占用", addr)
	}
	old := map[string]*trackListener{}
	var cleared []string
	for _, addr := range removed {
		old[addr] = s.active[addr]
		if slices.ContainsFunc(added, func(a string) bool { return conflicts(a, addr) }) {
			s.active[addr].stop()
			cleared = append(cleared, addr)
		}
	}
	opened := map[string]*trackListener{}
	var bindErr error
	var missing []string
	for _, addr := range added {
		l, err := listenOn(addr)
		// An address that was accepted before may be away for now.
		if listen.NotAvailable(err) && slices.Contains(s.missing, addr) {
			missing = append(missing, addr)
			continue
		}
		if err != nil {
			bindErr = err
			break
		}
		opened[addr] = l
	}
	if bindErr != nil {
		for _, l := range opened {
			l.Close()
		}
		var lost []string
		for _, addr := range cleared {
			l, err := listenOn(addr)
			if err != nil {
				delete(s.active, addr)
				old[addr].dropConns(connGrace)
				lost = append(lost, addr)
				continue
			}
			l.conns = old[addr].conns // a later removal still ends them
			s.active[addr] = l
			s.serveLocked(addr, l)
		}
		s.order = slices.DeleteFunc(s.order, func(a string) bool { return slices.Contains(lost, a) })
		s.mu.Unlock()
		if len(lost) > 0 {
			bindErr = i18n.Errorf("%w; could not listen on %s again", "%w；无法重新监听 %s", bindErr, strings.Join(lost, ", "))
		}
		return s.bound(), bindErr
	}
	for _, addr := range removed {
		delete(s.active, addr)
		old[addr].stop()
		old[addr].dropConns(connGrace)
	}
	for addr, l := range opened {
		s.active[addr] = l
		s.serveLocked(addr, l)
	}
	s.missing = missing
	s.order = slices.Compact(slices.Clone(addrs))
	s.order = slices.DeleteFunc(s.order, func(a string) bool { return s.active[a] == nil })
	s.mu.Unlock()
	return s.bound(), nil
}

// trackListener remembers its open connections, so removing a listen address
// also ends the sessions (event streams, keep-alive) that came in through it.
type trackListener struct {
	net.Listener
	conns  *connSet // shared with the listener a failed reload binds again
	mu     sync.Mutex
	closed bool
}

// connSet is the open connections accepted on one address.
type connSet struct {
	mu    sync.Mutex
	conns map[*trackConn]struct{}
}

func (l *trackListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	tc := &trackConn{Conn: c, set: l.conns}
	l.mu.Lock()
	closed := l.closed
	if !closed {
		l.conns.mu.Lock()
		l.conns.conns[tc] = struct{}{}
		l.conns.mu.Unlock()
	}
	l.mu.Unlock()
	if closed {
		c.Close()
		return nil, net.ErrClosed
	}
	return tc, nil
}

// stop closes the listening socket; accepted connections stay open.
func (l *trackListener) stop() {
	l.mu.Lock()
	l.closed = true
	l.mu.Unlock()
	l.Listener.Close()
}

// dropConns closes the accepted connections after a delay.
func (l *trackListener) dropConns(after time.Duration) {
	time.AfterFunc(after, func() {
		s := l.conns
		s.mu.Lock()
		conns := s.conns
		s.conns = map[*trackConn]struct{}{}
		s.mu.Unlock()
		for c := range conns {
			c.Conn.Close()
		}
	})
}

type trackConn struct {
	net.Conn
	set  *connSet
	once sync.Once
}

func (c *trackConn) Close() error {
	c.once.Do(func() {
		c.set.mu.Lock()
		delete(c.set.conns, c)
		c.set.mu.Unlock()
	})
	return c.Conn.Close()
}

var _ interface{ CloseWrite() error } = (*trackConn)(nil)

// CloseWrite lets net/http half-close before closing, so a client still
// sending a rejected request body reads the reply instead of a reset.
func (c *trackConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

// ReadFrom keeps the sendfile path of the underlying TCP connection.
func (c *trackConn) ReadFrom(r io.Reader) (int64, error) {
	if rf, ok := c.Conn.(io.ReaderFrom); ok {
		return rf.ReadFrom(r)
	}
	return io.Copy(c.Conn, r)
}
