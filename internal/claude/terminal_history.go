package claude

import (
	"errors"
	"os"

	"cc-remote/internal/i18n"
)

// TerminalHistory is the incremental transcript reader for one online terminal.
// The terminal owns it and serializes calls to Read.
type TerminalHistory struct {
	configDir string
	id        string
	path      string
	cursor    transcriptCursor
}

// Read returns a metadata snapshot and newly read events. Reset means the
// caller must rebuild any derived state before applying the returned batch.
// Changed also reports metadata-only writes. A missing transcript is common
// before the first prompt and may be read again on a subsequent call.
func (h *TerminalHistory) Read(configDir, id string) (session NativeSession, events []Event, reset, changed bool, err error) {
	if h.id == "" || h.id != id || h.configDir != configDir {
		if !uuidPattern.MatchString(id) {
			return NativeSession{}, nil, false, false, errors.New(i18n.T("invalid Claude session UUID", "无效的 Claude 会话 UUID"))
		}
		*h = TerminalHistory{configDir: configDir, id: id}
	}
	if h.path == "" {
		h.path, err = findNativePath(configDir, id)
		if err != nil {
			return NativeSession{}, nil, false, false, err
		}
	}
	events, reset, changed, err = h.cursor.read(h.path, id)
	if errors.Is(err, os.ErrNotExist) {
		h.path = ""
		h.cursor = transcriptCursor{}
	}
	if err != nil {
		return NativeSession{}, nil, false, false, err
	}
	return h.cursor.session, events, reset, changed, nil
}
