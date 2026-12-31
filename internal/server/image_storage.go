package server

import (
	"net/http"
	"time"

	"cc-remote/internal/store"
)

type imageStorageSetting struct {
	Count    int   `json:"count"`
	Bytes    int64 `json:"bytes"`
	LimitMiB int   `json:"limitMiB"`
	MinMiB   int   `json:"minMiB"`
	MaxMiB   int   `json:"maxMiB"`
}

func (s *Server) imageUsage() imageStorageSetting {
	u := s.store.ImageUsage()
	return imageStorageSetting{u.Count, u.Bytes, u.LimitMiB, store.MinImageLimitMiB, store.MaxImageLimitMiB}
}

func (s *Server) imageStorage(w http.ResponseWriter, r *http.Request) {
	l := s.lang(r)
	if r.Method == http.MethodPut {
		var req struct {
			LimitMiB int `json:"limitMiB"`
		}
		if !decode(w, r, &req) {
			return
		}
		if req.LimitMiB < store.MinImageLimitMiB || req.LimitMiB > store.MaxImageLimitMiB {
			fail(w, http.StatusBadRequest, l.F("Enter a whole number between %d and %d MiB", "请输入 %d 到 %d MiB 之间的整数", store.MinImageLimitMiB, store.MaxImageLimitMiB))
			return
		}
		if err := s.store.SetImageLimitMiB(req.LimitMiB); err != nil {
			fail(w, http.StatusInternalServerError, l.T("Could not save the image storage limit", "无法保存图片存储上限"))
			return
		}
	}
	respond(w, http.StatusOK, s.imageUsage())
}

// cleanImages deletes stored images. olderThanDays is required, so that an
// empty request cannot delete everything; 0 means all.
func (s *Server) cleanImages(w http.ResponseWriter, r *http.Request) {
	var req struct {
		OlderThanDays *int `json:"olderThanDays"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.OlderThanDays == nil || *req.OlderThanDays < 0 || *req.OlderThanDays > 36500 {
		fail(w, http.StatusBadRequest, s.lang(r).T("Invalid request body", "无效的请求内容"))
		return
	}
	s.store.CleanImages(time.Duration(*req.OlderThanDays) * 24 * time.Hour)
	respond(w, http.StatusOK, s.imageUsage())
}
