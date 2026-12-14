package claude

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"time"
	"unicode/utf8"
)

const titleSystemPrompt = "You name chat sessions. Reply with only a short title (at most 6 words, or 20 Chinese characters) in the language of the user's message. No quotes, no trailing punctuation, no explanation."

// TitleFromText shortens the first user message into a fallback title.
func TitleFromText(text string) string {
	return cleanTitle(text, 40)
}

// cleanTitle keeps the first non-empty line, strips quotes and trailing
// punctuation, and cuts it to max characters.
func cleanTitle(text string, max int) string {
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		line = strings.TrimRight(line, ".。!！?？:：,，")
		line = strings.Trim(line, "\"'`“”‘’「」#* ")
		if line == "" {
			continue
		}
		if utf8.RuneCountInString(line) > max {
			line = string([]rune(line)[:max])
		}
		return line
	}
	return ""
}

// GenerateTitle asks a small model for a session title with one
// `claude -p` call. It runs in an empty temporary directory (no project
// instructions to load), without tools or a saved session, and with the
// supplier environment of o so it is billed like the session itself.
func GenerateTitle(ctx context.Context, o Options, user, assistant string) (string, error) {
	if o.Executable == "" {
		o.Executable = "claude"
	}
	dir, err := os.MkdirTemp("", "cc-remote-title-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	// No settings sources, MCP servers or slash commands: they would load the
	// user's plugins and hooks, which cost seconds per start (credentials and
	// the supplier come from the environment, not from settings).
	cmd := exec.CommandContext(ctx, o.Executable, "-p", "--model", "haiku", "--no-session-persistence", "--tools", "",
		"--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--system-prompt", titleSystemPrompt)
	cmd.Dir = dir
	o.Cwd = dir
	cmd.Env = runEnvironment(os.Environ(), o)
	configureProcess(cmd)
	cmd.Cancel = func() error {
		killProcessTree(cmd)
		return nil
	}
	cmd.WaitDelay = time.Second
	prompt := "User message:\n" + clip(user, 1500)
	if assistant != "" {
		prompt += "\n\nAssistant reply:\n" + clip(assistant, 800)
	}
	cmd.Stdin = strings.NewReader(prompt + "\n\nWrite the title.")
	var out bytes.Buffer
	var stderr limitedBuffer
	cmd.Stdout, cmd.Stderr = &out, &stderr
	if err := cmd.Run(); err != nil {
		return "", errors.New("generate title: " + err.Error() + ": " + strings.TrimSpace(stderr.String()))
	}
	title := cleanTitle(out.String(), 60)
	if title == "" {
		return "", errors.New("generate title: empty reply")
	}
	return title, nil
}

func clip(s string, max int) string {
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	return string([]rune(s)[:max])
}
