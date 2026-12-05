package claude

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"cc-remote/internal/jsonedit"
)

// AllowsDefaultSendNow checks the chord cc-remote can send through a plain
// PTY. Read the file on each attempt because Claude reloads custom bindings.
func AllowsDefaultSendNow(configDir string) bool {
	if configDir == "" {
		return false
	}
	raw, err := os.ReadFile(filepath.Join(configDir, "keybindings.json"))
	if err != nil {
		return errors.Is(err, fs.ErrNotExist)
	}
	var config struct {
		Bindings []struct {
			Bindings map[string]*string
		}
	}
	if err := json.Unmarshal(jsonedit.StripBOM(raw), &config); err != nil {
		return false
	}
	const chord = "ctrl+x ctrl+s"
	for _, block := range config.Bindings {
		for key, action := range block.Bindings {
			key = strings.Join(strings.Fields(strings.ToLower(key)), " ")
			key = strings.ReplaceAll(key, "control+", "ctrl+")
			switch {
			case key == chord:
				if action == nil || *action != "chat:sendNow" {
					return false
				}
			case key == "ctrl+x":
				if action != nil {
					return false
				}
			case strings.HasPrefix(key, chord+" "):
				if action != nil {
					return false
				}
			}
		}
	}
	return true
}
