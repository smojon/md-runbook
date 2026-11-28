//go:build unix && !linux && !darwin

package gate

// readOnlyFS: unknown here, so never (the ownership rule applies).
func readOnlyFS(string) bool { return false }
