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

// Info is the static description of one engine.
type Info struct {
	ID   ID           `json:"id"`
	Name string       `json:"name"`
	Caps Capabilities `json:"capabilities"`
}

var engines = []Info{
	{ID: Claude, Name: "Claude Code", Caps: Capabilities{
		SendNow: true, ResumeCreate: true, ModeSwitch: true, Terminal: true,
		Fork: true, Revert: true, NativeHistory: true, Suppliers: true,
	}},
	{ID: Codex, Name: "Codex", Caps: Capabilities{
		Steer: true, LiveConfigure: true, Terminal: true,
		Fork: true, Revert: true, NativeHistory: true, Suppliers: true, Accounts: true,
	}},
	{ID: Agy, Name: "Antigravity", Caps: Capabilities{LiveConfigure: true}},
}

// All returns every registered engine in display order.
func All() []Info { return append([]Info(nil), engines...) }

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
