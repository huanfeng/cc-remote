package server

import (
	"log"
	"net/http"
	"slices"

	"cc-remote/internal/engine"
)

// hiddenEngines lists the engines pages leave out of what they offer. It is a
// display choice for all devices: existing sessions and the API are unaffected.
func (s *Server) hiddenEngines() ([]string, error) {
	hidden := []string{}
	for _, id := range engine.IDs() {
		off, err := s.store.EngineHidden(id)
		if err != nil {
			return nil, err
		}
		if off {
			hidden = append(hidden, id)
		}
	}
	return hidden, nil
}

// engineVisibility is PUT /api/settings/engines {"engine":"codex","hidden":true}.
// One engine per request, so two devices do not undo each other's change.
func (s *Server) engineVisibility(w http.ResponseWriter, r *http.Request) {
	l := s.lang(r)
	var req struct {
		Engine string `json:"engine"`
		Hidden *bool  `json:"hidden"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.Hidden == nil || !slices.Contains(engine.IDs(), req.Engine) {
		fail(w, http.StatusBadRequest, l.T("Unknown engine or missing value", "引擎未知或缺少取值"))
		return
	}
	err := s.store.SetEngineHidden(req.Engine, *req.Hidden)
	var hidden []string
	if err == nil {
		hidden, err = s.hiddenEngines()
	}
	if err != nil {
		log.Printf("engine visibility: %v", err)
		fail(w, http.StatusInternalServerError, l.T("Could not save the engine setting", "无法保存引擎设置"))
		return
	}
	respond(w, http.StatusOK, map[string]any{"hidden": hidden})
}
