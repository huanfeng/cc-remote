// Package engine is the registry of agent engines (Claude Code, Codex, ...).
//
// It is a dependency-free leaf: it only knows engine identities and what each
// one can do, so the store, server and terminal code can ask "is this a valid
// engine" and "does it support X" without hard-coding engine names. Adding an
// engine starts with one entry in the table below.
//
// The API and database call the engine a "provider"; the string value is the
// same as an engine ID.
package engine

// ID is the stable identifier stored in sessions, profiles and preferences.
type ID = string

const (
	Claude ID = "claude"
	Codex  ID = "codex"
	Agy    ID = "agy"
)

// Capabilities describes optional features. Callers must branch on these
// instead of on engine names, so an engine that lacks a feature is simply
// reported as unsupported.
type Capabilities struct {
	// Steer appends instructions to a running turn.
	Steer bool `json:"steer"`
	// LiveConfigure changes model and effort without restarting the process.
	LiveConfigure bool `json:"liveConfigure"`
	// SendNow lets a queued message interrupt the running turn.
	SendNow bool `json:"sendNow"`
	// ResumeCreate starts a managed session from an existing native session
	// id at creation time.
	ResumeCreate bool `json:"resumeCreate"`
	// ModeSwitch converts a session between managed and terminal modes.
	ModeSwitch bool `json:"modeSwitch"`
	// Terminal offers a native terminal mode.
	Terminal bool `json:"terminal"`
	// Fork branches a session at a message or turn.
	Fork bool `json:"fork"`
	// Revert rolls native history back to an earlier message or turn.
	Revert bool `json:"revert"`
	// NativeHistory imports and searches sessions created by the CLI itself.
	NativeHistory bool `json:"nativeHistory"`
	// Suppliers allows third-party provider profiles (API endpoint, key).
	Suppliers bool `json:"suppliers"`
	// Accounts uses CLI-managed accounts with an in-app login flow.
	Accounts bool `json:"accounts"`
}

// Form is how a session runs: driven by the host over the engine's own
// interface, or as the CLI's interactive terminal.
type Form string

const (
	Managed  Form = "managed"
	Terminal Form = "terminal"
)

// Channel is how the host reaches the engine, from most to least direct:
// the engine's own local interface (structured events and requests), or the
// interactive terminal (keystrokes in, screen and hooks out). Reading the
// engine's session files alone is not a channel; it only gives native history.
type Channel string

const (
	// Native is the engine's own local interface: stream-json, app-server, ACP.
	Native Channel = "native"
	// PTY is the interactive CLI in a pseudo-terminal.
	PTY Channel = "pty"
)

// FormInfo says how one form of an engine works and whether it has been
// checked against the real CLI (not only a fake one).
type FormInfo struct {
	Form     Form    `json:"form"`
	Channel  Channel `json:"channel"`
	Verified bool    `json:"verified"`
}

// Info is the static description of one engine.
type Info struct {
	ID    ID           `json:"id"`
	Name  string       `json:"name"`
	Forms []FormInfo   `json:"forms"`
	Caps  Capabilities `json:"capabilities"`
}

var engines = []Info{
	{ID: Claude, Name: "Claude Code", Forms: []FormInfo{{Managed, Native, true}, {Terminal, PTY, true}}, Caps: Capabilities{
		SendNow: true, ResumeCreate: true, ModeSwitch: true, Terminal: true,
		Fork: true, Revert: true, NativeHistory: true, Suppliers: true,
	}},
	{ID: Codex, Name: "Codex", Forms: []FormInfo{{Managed, Native, true}, {Terminal, PTY, true}}, Caps: Capabilities{
		Steer: true, LiveConfigure: true, Terminal: true,
		Fork: true, Revert: true, NativeHistory: true, Suppliers: true, Accounts: true,
	}},
	{ID: Agy, Name: "Antigravity", Forms: []FormInfo{{Managed, Native, true}}, Caps: Capabilities{LiveConfigure: true, NativeHistory: true}},
}

// All returns every registered engine in display order.
func All() []Info {
	out := make([]Info, len(engines))
	for i, e := range engines {
		e.Forms = append([]FormInfo(nil), e.Forms...)
		out[i] = e
	}
	return out
}

// HasForm reports whether the engine can run a session in the given form.
func HasForm(id ID, f Form) bool {
	e, _ := Lookup(id)
	for _, x := range e.Forms {
		if x.Form == f {
			return true
		}
	}
	return false
}

// IDs returns the engine IDs in display order.
func IDs() []ID {
	out := make([]ID, len(engines))
	for i, e := range engines {
		out[i] = e.ID
	}
	return out
}

// Lookup finds an engine by ID.
func Lookup(id ID) (Info, bool) {
	for _, e := range engines {
		if e.ID == id {
			return e, true
		}
	}
	return Info{}, false
}

// Valid reports whether id names a registered engine.
func Valid(id ID) bool { _, ok := Lookup(id); return ok }

// Name is the display name. Unknown IDs fall back to the default engine's
// name, which keeps legacy rows without a provider readable.
func Name(id ID) string {
	if e, ok := Lookup(id); ok {
		return e.Name
	}
	return engines[0].Name
}

// Caps returns the capabilities of id, or the zero value for unknown engines.
func Caps(id ID) Capabilities {
	e, _ := Lookup(id)
	return e.Caps
}
