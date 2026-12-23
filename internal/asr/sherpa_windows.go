package asr

import "golang.org/x/sys/windows"

// openLibrary resolves the library's dependencies from its own directory
// first: System32 ships an older onnxruntime.dll that would otherwise win and
// fail the API version check.
func openLibrary(path string) (uintptr, error) {
	h, err := windows.LoadLibraryEx(path, 0, windows.LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR|windows.LOAD_LIBRARY_SEARCH_DEFAULT_DIRS)
	return uintptr(h), err
}
