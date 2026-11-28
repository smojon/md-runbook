//go:build darwin

package gate

import "syscall"

// readOnlyFS: the file system of path is mounted read-only (statfs f_flags MNT_RDONLY).
func readOnlyFS(path string) bool {
	var st syscall.Statfs_t
	return syscall.Statfs(path, &st) == nil && st.Flags&1 != 0 // MNT_RDONLY
}
