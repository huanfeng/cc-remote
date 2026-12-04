package server

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

var errHostPath = errors.New("invalid absolute host path")

type hostFileListing struct {
	projectListing
	Path   string `json:"path"`
	Parent string `json:"parent,omitempty"`
}

// hostLocalPath parses absolute paths on the host, using the local volume as
// the root. UNC paths and Windows device namespaces are not local volumes.
func hostLocalPath(path string) (root, local string, err error) {
	if len(path) > maxProjectPath || !filepath.IsAbs(path) || strings.ContainsRune(path, 0) ||
		strings.HasPrefix(path, "//") {
		return "", "", errHostPath
	}
	path = filepath.Clean(path)
	volume := filepath.VolumeName(path)
	if runtime.GOOS == "windows" && (len(volume) != 2 || volume[1] != ':') {
		return "", "", errHostPath
	}
	root = volume + string(filepath.Separator)
	relative, err := filepath.Rel(root, path)
	if err != nil {
		return "", "", errHostPath
	}
	slash := filepath.ToSlash(relative)
	if runtime.GOOS == "windows" && slash != "." {
		for part := range strings.SplitSeq(slash, "/") {
			if strings.TrimRight(part, ". ") != part {
				return "", "", errHostPath
			}
		}
	}
	local, err = filepath.Localize(slash)
	if err != nil {
		return "", "", errHostPath
	}
	return root, local, nil
}

func (s *Server) openHostBrowserPath(w http.ResponseWriter, r *http.Request, directory bool) (*os.File, string, fs.FileInfo, bool) {
	session, err := s.store.Get(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusNotFound, s.lang(r).T("Session not found", "会话不存在"))
		return nil, "", nil, false
	}
	path := r.URL.Query().Get("path")
	if path == "" && directory {
		path = session.Cwd
	}
	return s.openHostPath(w, r, path, directory)
}

func (s *Server) openHostPath(w http.ResponseWriter, r *http.Request, path string, directory bool) (*os.File, string, fs.FileInfo, bool) {
	l := s.lang(r)
	root, local, err := hostLocalPath(path)
	if err != nil || !localBrowserVolume(root) {
		fail(w, http.StatusBadRequest, l.T("Enter an absolute path on a local drive", "请输入宿主本地磁盘上的绝对路径"))
		return nil, "", nil, false
	}
	f, path, info, err := openOrdinaryPath(root, local, directory)
	if errors.Is(err, fs.ErrPermission) {
		fail(w, http.StatusForbidden, l.T("The host cannot access this path", "宿主没有权限访问此路径"))
		return nil, "", nil, false
	}
	if err != nil {
		fail(w, http.StatusNotFound, l.T("The host path is unavailable", "无法打开此宿主路径"))
		return nil, "", nil, false
	}
	return f, path, info, true
}

func (s *Server) hostFiles(w http.ResponseWriter, r *http.Request) {
	dir, path, _, ok := s.openHostBrowserPath(w, r, true)
	if !ok {
		return
	}
	defer dir.Close()
	listing, ok := s.listHostFolder(w, r, dir, path, false)
	if ok {
		respond(w, http.StatusOK, listing)
	}
}

func (s *Server) hostDirectories(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	if path == "" {
		path = s.cfg.Cwd
		// The host's configured working directory can use a Windows short name
		// or an alias. Resolve it before the browser checks the full path.
		if root, _, err := hostLocalPath(path); err == nil && localBrowserVolume(root) {
			if canonical, err := filepath.EvalSymlinks(path); err == nil {
				path = canonical
			}
		}
	}
	dir, path, _, ok := s.openHostPath(w, r, path, true)
	if !ok {
		return
	}
	defer dir.Close()
	listing, ok := s.listHostFolder(w, r, dir, path, true)
	if ok {
		respond(w, http.StatusOK, struct {
			hostFileListing
			Roots []string `json:"roots,omitempty"`
		}{listing, hostBrowserRoots()})
	}
}

func (s *Server) listHostFolder(w http.ResponseWriter, r *http.Request, dir *os.File, path string, directoriesOnly bool) (hostFileListing, bool) {
	list, err := readBrowserEntries(dir, func(name string, directory bool) (string, bool) {
		if directoriesOnly && !directory {
			return "", false
		}
		child := filepath.Join(path, name)
		_, _, err := hostLocalPath(child)
		return filepath.ToSlash(child), err == nil
	})
	if err != nil {
		fail(w, http.StatusInternalServerError, s.lang(r).T("Could not list the host folder", "无法读取宿主目录"))
		return hostFileListing{}, false
	}
	listing := hostFileListing{projectListing: list, Path: filepath.ToSlash(path)}
	if parent := filepath.Dir(path); parent != path {
		listing.Parent = filepath.ToSlash(parent)
	}
	return listing, true
}

// External files use an authenticated preview endpoint, without download tickets.
func (s *Server) hostFileContent(w http.ResponseWriter, r *http.Request) {
	f, path, info, ok := s.openHostBrowserPath(w, r, false)
	if ok {
		s.serveFilePreview(w, r, f, path, info)
	}
}
