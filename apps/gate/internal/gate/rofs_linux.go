//go:build linux

package gate

import "syscall"

// readOnlyFS: the file system of path is mounted read-only (statfs f_flags ST_RDONLY, which
// includes a read-only bind mount such as a readOnly volumeMount).
func readOnlyFS(path string) bool {
	var st syscall.Statfs_t
	return syscall.Statfs(path, &st) == nil && int64(st.Flags)&1 != 0 // ST_RDONLY
}
