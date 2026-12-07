package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf8"

	"cc-remote/internal/store"
)

const maxProjectText = 2 << 20

var (
	errProjectTextSize    = errors.New("project text is too large")
	errProjectTextType    = errors.New("project file is not UTF-8 text")
	errProjectTextChanged = errors.New("project file changed")
)

func textRevision(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func validProjectText(data []byte) bool {
	return utf8.Valid(data) && bytes.IndexByte(data, 0) < 0
}

func readProjectText(f *os.File) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(f, maxProjectText+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxProjectText {
		return nil, errProjectTextSize
	}
	if !validProjectText(data) {
		return nil, errProjectTextType
	}
	return data, nil
}

// Textarea values use LF. Preserve the original line-ending style and UTF-8 BOM.
func restoreProjectTextFormat(original, text string) string {
	const bom = "\xef\xbb\xbf"
	if strings.HasPrefix(original, bom) && !strings.HasPrefix(text, bom) {
		text = bom + text
	}
	if first := strings.IndexAny(original, "\r\n"); first >= 0 && original[first] == '\r' {
		ending := "\r"
		if strings.HasPrefix(original[first:], "\r\n") {
			ending = "\r\n"
		}
		text = strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(text)
		text = strings.ReplaceAll(text, "\n", ending)
	}
	return text
}

// Tie the edit to the verified directory handle. The temporary file
// and the target name are both looked up relative to this same directory.
func editTextDirectory(cwd, local string) (*os.Root, error) {
	parent := filepath.Dir(local)
	dir, _, info, err := openOrdinaryPath(cwd, parent, true)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	project, err := os.OpenRoot(cwd)
	if err != nil {
		return nil, err
	}
	defer project.Close()
	root, err := project.OpenRoot(parent)
	if err != nil {
		return nil, err
	}
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		root.Close()
		return nil, errProjectTextChanged
	}
	return root, nil
}

func replaceProjectText(root *os.Root, name string, info fs.FileInfo, original []byte, text string) error {
	tmp := ".cc-remote-edit-" + store.ID()
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	if _, err = f.WriteString(text); err == nil {
		err = f.Chmod(info.Mode().Perm())
	}
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	current, err := root.Lstat(name)
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(info, current) {
		return errProjectTextChanged
	}
	// Check write access to the existing file even though the final operation is a rename.
	check, err := root.OpenFile(name, os.O_RDWR|syscall.O_NONBLOCK, 0)
	if errors.Is(err, fs.ErrPermission) {
		return err
	}
	if err != nil {
		return errProjectTextChanged
	}
	opened, statErr := check.Stat()
	if statErr != nil || !os.SameFile(info, opened) || !opened.Mode().IsRegular() {
		check.Close()
		return errProjectTextChanged
	}
	fresh, readErr := readProjectText(check)
	check.Close()
	if readErr != nil || !bytes.Equal(fresh, original) {
		return errProjectTextChanged
	}
	return root.Rename(tmp, name)
}

func (s *Server) projectTextFile(w http.ResponseWriter, r *http.Request) {
	s.editableTextFile(w, r, false)
}

func (s *Server) hostTextFile(w http.ResponseWriter, r *http.Request) {
	s.editableTextFile(w, r, true)
}

func (s *Server) editableTextFile(w http.ResponseWriter, r *http.Request, host bool) {
	l := s.lang(r)
	session, err := s.store.Get(r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusNotFound, l.T("Session not found", "会话不存在"))
		return
	}
	requested := r.URL.Query().Get("path")
	cwd := session.Cwd
	var local string
	if host {
		cwd, local, err = hostLocalPath(requested)
		if err != nil || !localBrowserVolume(cwd) {
			fail(w, http.StatusBadRequest, l.T("Enter an absolute path on a local drive", "请输入宿主本地磁盘上的绝对路径"))
			return
		}
		for part := range strings.SplitSeq(filepath.ToSlash(local), "/") {
			if strings.EqualFold(part, ".git") {
				fail(w, http.StatusNotFound, l.T("The host path is unavailable", "无法打开此宿主路径"))
				return
			}
		}
	} else {
		local, err = projectLocalPath(requested, false)
	}
	if err != nil {
		if errors.Is(err, errProjectPath) {
			fail(w, http.StatusBadRequest, l.T("Enter a path relative to the project", "请输入相对于项目的路径"))
		} else {
			fail(w, http.StatusNotFound, l.T("Project file is unavailable", "无法打开项目文件"))
		}
		return
	}
	if downloadOnlyFile(requested) {
		s.projectTextError(w, r, errProjectTextType)
		return
	}
	var incoming []byte
	revision := r.URL.Query().Get("revision")
	if r.Method == http.MethodPut {
		if _, err := hex.DecodeString(revision); len(revision) != 2*sha256.Size || err != nil {
			fail(w, http.StatusBadRequest, l.T("A file revision is required", "缺少文件版本"))
			return
		}
		body := http.MaxBytesReader(w, r.Body, maxProjectText)
		defer body.Close()
		incoming, err = io.ReadAll(body)
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				s.projectTextError(w, r, errProjectTextSize)
			} else {
				fail(w, http.StatusBadRequest, l.T("Could not read the new file contents", "无法读取新的文件内容"))
			}
			return
		}
		if !validProjectText(incoming) {
			s.projectTextError(w, r, errProjectTextType)
			return
		}
		s.projectFileMu.Lock()
		defer s.projectFileMu.Unlock()
	}
	var f *os.File
	var info fs.FileInfo
	var ok bool
	if host {
		f, _, info, ok = s.openHostPath(w, r, requested, false)
	} else {
		f, _, info, ok = s.projectFile(w, r, session, requested)
	}
	if !ok {
		return
	}
	original, err := readProjectText(f)
	f.Close()
	if err != nil {
		s.projectTextError(w, r, err)
		return
	}
	currentRevision := textRevision(original)
	if r.Method == http.MethodGet {
		respond(w, http.StatusOK, map[string]string{"text": string(original), "revision": currentRevision})
		return
	}
	if currentRevision != revision {
		s.projectTextError(w, r, errProjectTextChanged)
		return
	}
	text := restoreProjectTextFormat(string(original), string(incoming))
	if len(text) > maxProjectText {
		s.projectTextError(w, r, errProjectTextSize)
		return
	}
	if text != string(original) {
		root, err := editTextDirectory(cwd, local)
		if err == nil {
			err = replaceProjectText(root, filepath.Base(local), info, original, text)
			root.Close()
		}
		if err != nil {
			s.projectTextError(w, r, err)
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) projectTextError(w http.ResponseWriter, r *http.Request, err error) {
	l := s.lang(r)
	switch {
	case errors.Is(err, errProjectTextSize):
		fail(w, http.StatusRequestEntityTooLarge, l.T("The editable file is larger than 2 MiB", "文件超过 2 MiB 的编辑上限"))
	case errors.Is(err, errProjectTextType):
		fail(w, http.StatusUnsupportedMediaType, l.T("Only UTF-8 text files can be edited", "仅支持编辑 UTF-8 文本文件"))
	case errors.Is(err, errProjectTextChanged):
		fail(w, http.StatusConflict, l.T("The file changed on disk. Copy your changes before reopening it.", "磁盘上的文件已变更。请先复制你的修改，再重新打开文件。"))
	case errors.Is(err, fs.ErrPermission):
		fail(w, http.StatusForbidden, l.T("Permission denied while saving the file", "没有保存此文件的权限"))
	default:
		fail(w, http.StatusInternalServerError, l.T("Could not edit the file", "无法编辑文件"))
	}
}
