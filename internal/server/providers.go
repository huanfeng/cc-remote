package server

import (
	"context"
	"cc-remote/internal/engine"
	"net/http"

	"cc-remote/internal/claude"
	"cc-remote/internal/i18n"
)

func providerName(provider string) string { return engine.Name(provider) }

// hostCommandList is the command menu of an engine whose commands the host
// handles itself (everything but Claude Code, which runs its own natively).
func hostCommandList(l i18n.Lang, provider string) []webCommand {
	if provider == engine.Agy {
		menu := commandList(l)
		for i := range menu {
			switch menu[i].Name {
			case "model":
				menu[i].Description = l.T("Choose an Antigravity model; inherit restores its default", "选择 Antigravity 模型；inherit 恢复默认值")
			case "effort":
				menu[i].Description = l.T("Set the thought level: low, medium, high or xhigh", "设置思考强度：low、medium、high 或 xhigh")
			case "permission-mode":
				menu[i].Description = l.T("Set the mode: default, accept-edits, auto or plan", "设置模式：default、accept-edits、auto 或 plan")
			case "compact":
				menu[i].Description = l.T("Compact the Antigravity conversation context", "压缩 Antigravity 对话上下文")
			}
		}
		return menu
	}
	return codexCommandList(l)
}

func codexCommandList(l i18n.Lang) []webCommand {
	menu := commandList(l)
	for i := range menu {
		switch menu[i].Name {
		case "model":
			menu[i].Description = l.T("Choose a Codex model; inherit restores Codex defaults", "选择 Codex 模型；inherit 恢复 Codex 默认值")
		case "permission-mode":
			menu[i].Description = l.T("Set the Codex sandbox: read-only, workspace-write or danger-full-access", "设置 Codex 沙箱：read-only、workspace-write 或 danger-full-access")
		case "compact":
			menu[i].Description = l.T("Compact the Codex thread context", "压缩 Codex 线程上下文")
		}
	}
	return menu
}

// nativeProvider is requestProvider for endpoints over the CLI's own history,
// which not every engine has.
func nativeProvider(w http.ResponseWriter, r *http.Request) (string, bool) {
	p, ok := requestProvider(w, r)
	if ok && !engine.Caps(p).NativeHistory {
		fail(w, http.StatusBadRequest, "This engine has no native history")
		return "", false
	}
	return p, ok
}

// listNative is every session the engine's own CLI has stored.
func (s *Server) listNative(ctx context.Context, provider string) ([]claude.NativeSession, error) {
	switch provider {
	case engine.Codex:
		return s.listCodexNative()
	case engine.Agy:
		return s.listAgyNative(ctx)
	}
	return claude.ListNative(s.cfg.ClaudeConfigDir)
}

func requestProvider(w http.ResponseWriter, r *http.Request) (string, bool) {
	p := r.URL.Query().Get("provider")
	if p == "" {
		p = "claude"
	}
	if !engine.Valid(p) {
		fail(w, http.StatusBadRequest, "Invalid provider")
		return "", false
	}
	return p, true
}

func (s *Server) nativeHistory(r *http.Request, id string) (claude.NativeSession, []claude.Event, error) {
	switch r.URL.Query().Get("provider") {
	case engine.Codex:
		return s.codexNativeHistory(r.Context(), id)
	case engine.Agy:
		return s.agyNativeHistory(r.Context(), id)
	}
	return claude.NativeHistory(s.cfg.ClaudeConfigDir, id)
}
