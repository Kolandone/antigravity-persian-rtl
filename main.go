package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

//go:embed engine/rtl-core.js
var embeddedClientJS []byte

//go:embed assets/Vazirmatn-Variable.woff2
var embeddedVazirFont []byte

const (
	asarBlockSize      = 4 * 1024 * 1024
	desktopStartMarker = "/* === AG_PERSIAN_RTL_START === */"
	desktopEndMarker   = "/* === AG_PERSIAN_RTL_END === */"
	ideImportLine      = "import './ag-persian-rtl-main.js';"
)

var (
	oldIdeImportRe = regexp.MustCompile(`(?m)^[ \t]*import\s+['"]\./antigravity-rtl-main\.js['"];?[ \t]*\r?\n?`)
	ourIdeImportRe = regexp.MustCompile(`(?m)^[ \t]*import\s+['"]\./ag-persian-rtl-main\.js['"];?[ \t]*\r?\n?`)
	fontSrcBlockRe = regexp.MustCompile(`font-src\b([\s\S]*?);`)
	selfTokenRe    = regexp.MustCompile(`'self'`)
)

// =========================================================================
// Pure-Go ASAR Reader, Patcher & Integrity Verifier
// =========================================================================

type AsarIntegrity struct {
	Algorithm string   `json:"algorithm"`
	Hash      string   `json:"hash"`
	BlockSize int      `json:"blockSize"`
	Blocks    []string `json:"blocks"`
}

type AsarNode struct {
	Files      map[string]*AsarNode
	Link       string
	Size       *int64
	Offset     *string
	Unpacked   bool
	Executable bool
	Integrity  *AsarIntegrity
}

func (n *AsarNode) UnmarshalJSON(data []byte) error {
	var raw struct {
		Files      json.RawMessage `json:"files"`
		Link       string          `json:"link"`
		Size       *int64          `json:"size"`
		Offset     *string         `json:"offset"`
		Unpacked   bool            `json:"unpacked"`
		Executable bool            `json:"executable"`
		Integrity  *AsarIntegrity  `json:"integrity"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if raw.Files != nil {
		files := make(map[string]*AsarNode)
		if err := json.Unmarshal(raw.Files, &files); err != nil {
			return err
		}
		n.Files = files
		return nil
	}
	n.Link = raw.Link
	n.Size = raw.Size
	n.Offset = raw.Offset
	n.Unpacked = raw.Unpacked
	n.Executable = raw.Executable
	n.Integrity = raw.Integrity
	return nil
}

func (n AsarNode) MarshalJSON() ([]byte, error) {
	if n.Files != nil {
		return encodeJSONNoEscape(struct {
			Files map[string]*AsarNode `json:"files"`
		}{Files: n.Files})
	}
	if n.Link != "" {
		return encodeJSONNoEscape(struct {
			Link string `json:"link"`
		}{Link: n.Link})
	}
	return encodeJSONNoEscape(struct {
		Size       *int64         `json:"size,omitempty"`
		Offset     *string        `json:"offset,omitempty"`
		Unpacked   bool           `json:"unpacked,omitempty"`
		Executable bool           `json:"executable,omitempty"`
		Integrity  *AsarIntegrity `json:"integrity,omitempty"`
	}{
		Size:       n.Size,
		Offset:     n.Offset,
		Unpacked:   n.Unpacked,
		Executable: n.Executable,
		Integrity:  n.Integrity,
	})
}

func encodeJSONNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	b := buf.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	return b, nil
}

type AsarArchiveInfo struct {
	Header     *AsarNode
	JSONBytes  []byte
	DataOffset int64
	FileSize   int64
}

type AsarVerifyResult struct {
	PackedCount       int
	UnpackedCount     int
	SymlinkCount      int
	TotalPayloadBytes int64
}

func sha256BytesHex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func computeAsarIntegrity(data []byte) *AsarIntegrity {
	hash := sha256BytesHex(data)
	var blocks []string
	if len(data) == 0 {
		blocks = append(blocks, sha256BytesHex(nil))
	} else {
		for off := 0; off < len(data); off += asarBlockSize {
			end := off + asarBlockSize
			if end > len(data) {
				end = len(data)
			}
			blocks = append(blocks, sha256BytesHex(data[off:end]))
		}
	}
	return &AsarIntegrity{
		Algorithm: "SHA256",
		Hash:      hash,
		BlockSize: asarBlockSize,
		Blocks:    blocks,
	}
}

func normalizeRelPath(rel string) string {
	s := strings.ReplaceAll(rel, "\\", "/")
	return strings.TrimLeft(s, "/")
}

func resolveEntry(root *AsarNode, relPath string) *AsarNode {
	parts := strings.Split(normalizeRelPath(relPath), "/")
	cur := root
	for _, part := range parts {
		if part == "" {
			continue
		}
		if cur == nil || cur.Files == nil {
			return nil
		}
		next, ok := cur.Files[part]
		if !ok {
			return nil
		}
		cur = next
	}
	return cur
}

func ensureParentDir(root *AsarNode, relPath string) (*AsarNode, string, error) {
	rawParts := strings.Split(normalizeRelPath(relPath), "/")
	var parts []string
	for _, p := range rawParts {
		if p != "" {
			parts = append(parts, p)
		}
	}
	if len(parts) == 0 {
		return nil, "", fmt.Errorf("invalid ASAR path: %s", relPath)
	}
	fileName := parts[len(parts)-1]
	dirParts := parts[:len(parts)-1]

	cur := root
	for _, dirName := range dirParts {
		if cur.Files == nil {
			cur.Files = make(map[string]*AsarNode)
		}
		child, exists := cur.Files[dirName]
		if !exists {
			child = &AsarNode{Files: make(map[string]*AsarNode)}
			cur.Files[dirName] = child
		} else if child.Files == nil {
			return nil, "", fmt.Errorf("path segment %q is a file, not a directory", dirName)
		}
		cur = child
	}
	if cur.Files == nil {
		cur.Files = make(map[string]*AsarNode)
	}
	return cur, fileName, nil
}

func readAsarHeader(filePath string) (*AsarArchiveInfo, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if st.Size() < 16 {
		return nil, fmt.Errorf("invalid ASAR file (too small): %s", filePath)
	}

	hdr := make([]byte, 16)
	if _, err := io.ReadFull(f, hdr); err != nil {
		return nil, err
	}
	sizeField := binary.LittleEndian.Uint32(hdr[0:4])
	headerSize := binary.LittleEndian.Uint32(hdr[4:8])
	jsonWithPickle := binary.LittleEndian.Uint32(hdr[8:12])
	jsonLen := binary.LittleEndian.Uint32(hdr[12:16])

	if sizeField != 4 || jsonLen == 0 || int64(16)+int64(jsonLen) > st.Size() {
		return nil, fmt.Errorf("corrupt ASAR pickle header in: %s", filePath)
	}
	if headerSize < jsonLen+8 || jsonWithPickle < jsonLen+4 {
		return nil, fmt.Errorf("invalid ASAR header sizes in: %s", filePath)
	}

	jsonBytes := make([]byte, jsonLen)
	if _, err := io.ReadFull(f, jsonBytes); err != nil {
		return nil, err
	}

	var root AsarNode
	if err := json.Unmarshal(jsonBytes, &root); err != nil {
		return nil, err
	}
	return &AsarArchiveInfo{
		Header:     &root,
		JSONBytes:  jsonBytes,
		DataOffset: 8 + int64(headerSize),
		FileSize:   st.Size(),
	}, nil
}

func readAsarFile(filePath, relPath string) ([]byte, error) {
	info, err := readAsarHeader(filePath)
	if err != nil {
		return nil, err
	}
	entry := resolveEntry(info.Header, relPath)
	if entry == nil {
		return nil, fmt.Errorf("entry not found in ASAR: %s", relPath)
	}
	if entry.Files != nil {
		return nil, fmt.Errorf("entry is a directory, not a file: %s", relPath)
	}
	if entry.Unpacked {
		return os.ReadFile(filepath.Join(filePath+".unpacked", filepath.FromSlash(normalizeRelPath(relPath))))
	}
	if entry.Offset == nil || entry.Size == nil {
		return nil, fmt.Errorf("entry missing offset/size: %s", relPath)
	}
	offset, err := strconv.ParseInt(*entry.Offset, 10, 64)
	if err != nil {
		return nil, err
	}
	size := *entry.Size

	f, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	if _, err := f.Seek(info.DataOffset+offset, io.SeekStart); err != nil {
		return nil, err
	}
	buf := make([]byte, size)
	if _, err := io.ReadFull(f, buf); err != nil {
		return nil, err
	}
	return buf, nil
}

type copyJob struct {
	buf       []byte
	srcOffset int64
	size      int64
}

func patchAsar(srcPath, destPath string, replaceMap, addMap map[string][]byte) (*AsarVerifyResult, error) {
	info, err := readAsarHeader(srcPath)
	if err != nil {
		return nil, err
	}

	var newHeader AsarNode
	if err := json.Unmarshal(info.JSONBytes, &newHeader); err != nil {
		return nil, err
	}

	normReplace := make(map[string][]byte, len(replaceMap))
	for k, v := range replaceMap {
		norm := normalizeRelPath(k)
		existing := resolveEntry(&newHeader, norm)
		if existing == nil || existing.Files != nil {
			return nil, fmt.Errorf("cannot replace missing or directory ASAR entry: %s", norm)
		}
		normReplace[norm] = v
	}

	normAdd := make(map[string][]byte, len(addMap))
	for k, v := range addMap {
		norm := normalizeRelPath(k)
		normAdd[norm] = v
		parent, fileName, err := ensureParentDir(&newHeader, norm)
		if err != nil {
			return nil, err
		}
		sz := int64(len(v))
		off := "0"
		parent.Files[fileName] = &AsarNode{Size: &sz, Offset: &off}
	}

	var jobs []copyJob
	var payloadOffset int64

	var walk func(node *AsarNode, prefix string) error
	walk = func(node *AsarNode, prefix string) error {
		if node == nil || node.Files == nil {
			return nil
		}
		keys := make([]string, 0, len(node.Files))
		for k := range node.Files {
			keys = append(keys, k)
		}
		sort.Strings(keys)

		for _, name := range keys {
			child := node.Files[name]
			rel := name
			if prefix != "" {
				rel = prefix + "/" + name
			}
			if child.Files != nil {
				if err := walk(child, rel); err != nil {
					return err
				}
				continue
			}
			if child.Link != "" {
				continue
			}
			if child.Unpacked {
				child.Offset = nil
				continue
			}

			override, hasOverride := normAdd[rel]
			if !hasOverride {
				override, hasOverride = normReplace[rel]
			}
			if hasOverride {
				sz := int64(len(override))
				offStr := strconv.FormatInt(payloadOffset, 10)
				node.Files[name] = &AsarNode{
					Size:       &sz,
					Offset:     &offStr,
					Executable: child.Executable,
					Integrity:  computeAsarIntegrity(override),
				}
				jobs = append(jobs, copyJob{buf: override})
				payloadOffset += sz
			} else {
				if child.Offset == nil || child.Size == nil {
					return fmt.Errorf("packed entry missing offset/size: %s", rel)
				}
				origOffset, err := strconv.ParseInt(*child.Offset, 10, 64)
				if err != nil {
					return err
				}
				origSize := *child.Size
				offStr := strconv.FormatInt(payloadOffset, 10)
				child.Offset = &offStr
				jobs = append(jobs, copyJob{srcOffset: info.DataOffset + origOffset, size: origSize})
				payloadOffset += origSize
			}
		}
		return nil
	}

	if err := walk(&newHeader, ""); err != nil {
		return nil, err
	}

	newJSON, err := encodeJSONNoEscape(newHeader)
	if err != nil {
		return nil, err
	}
	jsonLen := len(newJSON)
	alignedLen := ((jsonLen + 3) / 4) * 4
	padLen := alignedLen - jsonLen

	pickleHdr := make([]byte, 16)
	binary.LittleEndian.PutUint32(pickleHdr[0:4], 4)
	binary.LittleEndian.PutUint32(pickleHdr[4:8], uint32(alignedLen+8))
	binary.LittleEndian.PutUint32(pickleHdr[8:12], uint32(alignedLen+4))
	binary.LittleEndian.PutUint32(pickleHdr[12:16], uint32(jsonLen))

	tmpPath := fmt.Sprintf("%s.tmp-%d-%d", destPath, os.Getpid(), time.Now().UnixNano())
	writeTmp := func() error {
		srcF, err := os.Open(srcPath)
		if err != nil {
			return err
		}
		defer srcF.Close()

		destF, err := os.Create(tmpPath)
		if err != nil {
			return err
		}
		defer destF.Close()

		bw := bufio.NewWriterSize(destF, 256*1024)
		if _, err := bw.Write(pickleHdr); err != nil {
			return err
		}
		if _, err := bw.Write(newJSON); err != nil {
			return err
		}
		if padLen > 0 {
			if _, err := bw.Write(make([]byte, padLen)); err != nil {
				return err
			}
		}

		copyBuf := make([]byte, 256*1024)
		for _, job := range jobs {
			if job.buf != nil {
				if _, err := bw.Write(job.buf); err != nil {
					return err
				}
			} else if job.size > 0 {
				if _, err := srcF.Seek(job.srcOffset, io.SeekStart); err != nil {
					return err
				}
				if _, err := io.CopyBuffer(bw, io.LimitReader(srcF, job.size), copyBuf); err != nil {
					return err
				}
			}
		}
		if err := bw.Flush(); err != nil {
			return err
		}
		return destF.Sync()
	}

	if err := writeTmp(); err != nil {
		_ = os.Remove(tmpPath)
		return nil, err
	}

	ver, err := verifyAsarIntegrity(tmpPath)
	if err != nil {
		_ = os.Remove(tmpPath)
		return nil, err
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		_ = os.Remove(tmpPath)
		return nil, err
	}
	return ver, nil
}

func verifyAsarIntegrity(filePath string) (*AsarVerifyResult, error) {
	info, err := readAsarHeader(filePath)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	res := &AsarVerifyResult{}
	buf := make([]byte, 256*1024)

	var walk func(node *AsarNode, prefix string) error
	walk = func(node *AsarNode, prefix string) error {
		if node == nil || node.Files == nil {
			return nil
		}
		for name, child := range node.Files {
			rel := name
			if prefix != "" {
				rel = prefix + "/" + name
			}
			if child.Files != nil {
				if err := walk(child, rel); err != nil {
					return err
				}
				continue
			}
			if child.Link != "" {
				res.SymlinkCount++
				continue
			}
			if child.Unpacked {
				res.UnpackedCount++
				continue
			}
			res.PackedCount++
			if child.Offset == nil || child.Size == nil {
				return fmt.Errorf("missing offset/size for %s", rel)
			}
			offset, err := strconv.ParseInt(*child.Offset, 10, 64)
			if err != nil || offset < 0 || *child.Size < 0 {
				return fmt.Errorf("invalid offset/size for %s", rel)
			}
			size := *child.Size
			absStart := info.DataOffset + offset
			if absStart+size > info.FileSize {
				return fmt.Errorf("entry out of bounds: %s (%d > %d)", rel, absStart+size, info.FileSize)
			}
			res.TotalPayloadBytes += size

			if child.Integrity != nil && child.Integrity.Algorithm == "SHA256" {
				blockSize := int64(child.Integrity.BlockSize)
				if blockSize <= 0 {
					blockSize = asarBlockSize
				}
				if size == 0 {
					emptyHash := sha256BytesHex(nil)
					if child.Integrity.Hash != "" && child.Integrity.Hash != emptyHash {
						return fmt.Errorf("SHA-256 mismatch on empty entry: %s", rel)
					}
					if len(child.Integrity.Blocks) > 0 && child.Integrity.Blocks[0] != emptyHash {
						return fmt.Errorf("block SHA-256 mismatch on empty entry: %s", rel)
					}
					continue
				}

				fileHasher := sha256.New()
				remaining := size
				pos := absStart
				blockIdx := 0

				for remaining > 0 {
					toRead := remaining
					if toRead > blockSize {
						toRead = blockSize
					}
					if _, err := f.Seek(pos, io.SeekStart); err != nil {
						return err
					}
					blockHasher := sha256.New()
					mw := io.MultiWriter(fileHasher, blockHasher)
					n, err := io.CopyBuffer(mw, io.LimitReader(f, toRead), buf)
					if err != nil || n != toRead {
						return fmt.Errorf("short read verifying %s", rel)
					}
					if blockIdx < len(child.Integrity.Blocks) {
						if hex.EncodeToString(blockHasher.Sum(nil)) != child.Integrity.Blocks[blockIdx] {
							return fmt.Errorf("block %d SHA-256 mismatch in %s", blockIdx, rel)
						}
					}
					pos += toRead
					remaining -= toRead
					blockIdx++
				}

				if child.Integrity.Hash != "" && hex.EncodeToString(fileHasher.Sum(nil)) != child.Integrity.Hash {
					return fmt.Errorf("file SHA-256 mismatch in %s", rel)
				}
			}
		}
		return nil
	}

	if err := walk(info.Header, ""); err != nil {
		return nil, err
	}
	return res, nil
}

// =========================================================================
// Antigravity Desktop & IDE Patcher
// =========================================================================

type AppPaths struct {
	DesktopResources string
	DesktopAsar      string
	IdeAppDir        string
	IdeOutDir        string
}

func getDefaultPaths() AppPaths {
	localAppData := os.Getenv("LOCALAPPDATA")
	if localAppData == "" {
		home, _ := os.UserHomeDir()
		localAppData = filepath.Join(home, "AppData", "Local")
	}
	desktopDir := os.Getenv("ANTIGRAVITY_DESKTOP_RESOURCES")
	if desktopDir == "" {
		desktopDir = filepath.Join(localAppData, "Programs", "antigravity", "resources")
	}
	ideAppDir := os.Getenv("ANTIGRAVITY_IDE_APP")
	if ideAppDir == "" {
		ideAppDir = filepath.Join(localAppData, "Programs", "Antigravity IDE", "resources", "app")
	}
	return AppPaths{
		DesktopResources: desktopDir,
		DesktopAsar:      filepath.Join(desktopDir, "app.asar"),
		IdeAppDir:        ideAppDir,
		IdeOutDir:        filepath.Join(ideAppDir, "out"),
	}
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func copyFile(src, dst string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o644)
}

func isProcessRunning(exeName string) bool {
	if runtime.GOOS != "windows" {
		return false
	}
	cmd := exec.Command("tasklist", "/NH", "/FO", "CSV", "/FI", "IMAGENAME eq "+exeName)
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(string(out)), `"`+strings.ToLower(exeName)+`"`)
}

func closeRunningProcess(exeName string) bool {
	if runtime.GOOS != "windows" {
		return true
	}
	_ = exec.Command("taskkill", "/F", "/IM", exeName, "/T").Run()
	for i := 0; i < 20; i++ {
		if !isProcessRunning(exeName) {
			time.Sleep(500 * time.Millisecond)
			return true
		}
		time.Sleep(250 * time.Millisecond)
	}
	return !isProcessRunning(exeName)
}

func relaunchDesktop(paths AppPaths) bool {
	exePath := filepath.Clean(filepath.Join(paths.DesktopResources, "..", "Antigravity.exe"))
	if !fileExists(exePath) {
		return false
	}
	cmd := exec.Command(exePath)
	return cmd.Start() == nil
}

type desktopStatus struct {
	Exists            bool
	Version           string
	Size              int64
	HasOurs           bool
	HasPersianGravity bool
	HasOldMmnaderi    bool
	IsClean           bool
}

func readAsarVersion(asarPath string) string {
	b, err := readAsarFile(asarPath, "package.json")
	if err != nil {
		return "unknown"
	}
	var pkg struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(b, &pkg); err != nil || pkg.Version == "" {
		return "unknown"
	}
	return pkg.Version
}

func inspectDesktopAsar(asarPath string) desktopStatus {
	st, err := os.Stat(asarPath)
	if err != nil || st.IsDir() {
		return desktopStatus{Exists: false}
	}
	res := desktopStatus{
		Exists:  true,
		Version: readAsarVersion(asarPath),
		Size:    st.Size(),
	}
	mainB, err1 := readAsarFile(asarPath, "dist/main.js")
	preloadB, err2 := readAsarFile(asarPath, "dist/preload.js")
	utilsB, err3 := readAsarFile(asarPath, "dist/utils.js")
	if err1 != nil || err2 != nil || err3 != nil {
		return res
	}
	mainTxt := string(mainB)
	preloadTxt := string(preloadB)
	utilsTxt := string(utilsB)

	res.HasOurs = strings.Contains(utilsTxt, desktopStartMarker)
	res.HasPersianGravity = strings.Contains(mainTxt, "antigravityRtlCss") || strings.Contains(preloadTxt, "persian-rtl")
	res.HasOldMmnaderi = strings.Contains(utilsTxt, "ANTIGRAVITY RTL PATCH") || strings.Contains(utilsTxt, "__antigravityRtlCore")
	res.IsClean = !res.HasOurs && !res.HasPersianGravity && !res.HasOldMmnaderi
	return res
}

type ideStatus struct {
	Exists         bool
	Version        string
	HasOurs        bool
	HasOldMmnaderi bool
}

func inspectIdeOut(ideOutDir, ideAppDir string) ideStatus {
	mainJs := filepath.Join(ideOutDir, "main.js")
	if !fileExists(mainJs) {
		return ideStatus{Exists: false}
	}
	res := ideStatus{Exists: true, Version: "unknown"}
	if pkgB, err := os.ReadFile(filepath.Join(ideAppDir, "package.json")); err == nil {
		var pkg struct {
			Version string `json:"version"`
		}
		if json.Unmarshal(pkgB, &pkg) == nil && pkg.Version != "" {
			res.Version = pkg.Version
		}
	}
	mainBytes, _ := os.ReadFile(mainJs)
	mainTxt := string(mainBytes)

	res.HasOurs = strings.Contains(mainTxt, "ag-persian-rtl-main.js") &&
		fileExists(filepath.Join(ideOutDir, "ag-persian-rtl-main.js")) &&
		fileExists(filepath.Join(ideOutDir, "ag-persian-rtl-client.js"))

	res.HasOldMmnaderi = strings.Contains(mainTxt, "antigravity-rtl-main.js") ||
		fileExists(filepath.Join(ideOutDir, "antigravity-rtl-main.js")) ||
		fileExists(filepath.Join(ideOutDir, "antigravity-rtl-client.js"))

	return res
}

func buildDesktopUtilsHook() string {
	return desktopStartMarker + `
    try {
      const __agFs = require('fs');
      const __agPath = require('path');
      const __agOs = require('os');
      const __agCfgFile = __agPath.join(__agOs.homedir(), '.ag-persian-rtl.json');
      const __agSafeFontRe = /^[\p{L}\p{N} ._-]{1,64}$/u;
      const __agReadCfg = () => {
        const cfg = { enabled: true, mode: 'full', smartBidi: true, faFont: '', fontSize: '', lineHeight: '1.7' };
        try {
          if (__agFs.existsSync(__agCfgFile)) {
            const raw = JSON.parse(__agFs.readFileSync(__agCfgFile, 'utf8'));
            if (raw && typeof raw === 'object') {
              if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled;
              if (raw.mode === 'smart' || raw.mode === 'full') cfg.mode = raw.mode;
              if (typeof raw.smartBidi === 'boolean') cfg.smartBidi = raw.smartBidi;
              if (typeof raw.faFont === 'string' && __agSafeFontRe.test(raw.faFont.trim())) cfg.faFont = raw.faFont.trim();
              if (typeof raw.fontSize === 'string' && raw.fontSize.trim() !== '') {
                const n = Number(raw.fontSize);
                if (Number.isFinite(n) && n >= 12 && n <= 24) cfg.fontSize = String(Math.round(n));
              }
              if (typeof raw.lineHeight === 'string' && raw.lineHeight.trim() !== '') {
                const n = Number(raw.lineHeight);
                if (Number.isFinite(n) && n >= 1.2 && n <= 2.4) cfg.lineHeight = n.toFixed(1);
              }
            }
          }
        } catch (_) {}
        return cfg;
      };
      win.webContents.on('console-message', (_ev, ...args) => {
        const msg = args.length === 1 && args[0] && typeof args[0] === 'object' ? args[0].message : args[1];
        if (typeof msg === 'string' && msg.startsWith('AG_PERSIAN_RTL_SAVE|')) {
          try {
            const next = JSON.parse(msg.slice('AG_PERSIAN_RTL_SAVE|'.length));
            if (next && typeof next === 'object') {
              let existing = {};
              try {
                if (__agFs.existsSync(__agCfgFile)) existing = JSON.parse(__agFs.readFileSync(__agCfgFile, 'utf8'));
              } catch (_) {}
              __agFs.writeFileSync(__agCfgFile, JSON.stringify({ ...existing, ...next }, null, 2), 'utf8');
            }
          } catch (_) {}
        }
      });
      const __agInject = () => {
        try {
          const currentUrl = win.webContents.getURL() || '';
          if (!/^https?:\/\/(127\.0\.0\.1|localhost):\d+/i.test(currentUrl)) return;
          const clientPath = __agPath.join(__dirname, 'ag-persian-rtl-client.js');
          if (!__agFs.existsSync(clientPath)) return;
          const fontPath = __agPath.join(__dirname, 'Vazirmatn-Variable.woff2');
          const fontBase64 = __agFs.existsSync(fontPath) ? __agFs.readFileSync(fontPath).toString('base64') : '';
          const cfgJson = JSON.stringify(__agReadCfg());
          let code = __agFs.readFileSync(clientPath, 'utf8');
          code = code
            .replace("'__FONT_BASE64__'", () => JSON.stringify(fontBase64))
            .replace('/* __RTL_CONFIG_START__ */ null /* __RTL_CONFIG_END__ */', () => cfgJson);
          void win.webContents.executeJavaScript(code).catch(() => {});
        } catch (_) {}
      };
      win.webContents.on('dom-ready', __agInject);
      win.webContents.on('did-finish-load', __agInject);
    } catch (_) {}
    ` + desktopEndMarker
}

func buildIdeMainHook() string {
	return `/**
 * Antigravity Persian RTL Main-Process Hook (IDE)
 */
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_FILE = path.join(os.homedir(), '.ag-persian-rtl.json');
const SAFE_FONT_RE = /^[\p{L}\p{N} ._-]{1,64}$/u;

let cachedFontBase64 = null;
function getFontBase64() {
  if (cachedFontBase64 === null) {
    const fontPath = path.join(__dirname, 'Vazirmatn-Variable.woff2');
    cachedFontBase64 = fs.existsSync(fontPath)
      ? fs.readFileSync(fontPath).toString('base64')
      : '';
  }
  return cachedFontBase64;
}

function readConfig() {
  const cfg = {
    enabled: true,
    mode: 'full',
    smartBidi: true,
    faFont: '',
    fontSize: '',
    lineHeight: '1.7',
  };
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled;
        if (raw.mode === 'smart' || raw.mode === 'full') cfg.mode = raw.mode;
        if (typeof raw.smartBidi === 'boolean') cfg.smartBidi = raw.smartBidi;
        if (typeof raw.faFont === 'string' && SAFE_FONT_RE.test(raw.faFont.trim())) {
          cfg.faFont = raw.faFont.trim();
        }
        if (typeof raw.fontSize === 'string' && raw.fontSize.trim() !== '') {
          const n = Number(raw.fontSize);
          if (Number.isFinite(n) && n >= 12 && n <= 24) cfg.fontSize = String(Math.round(n));
        }
        if (typeof raw.lineHeight === 'string' && raw.lineHeight.trim() !== '') {
          const n = Number(raw.lineHeight);
          if (Number.isFinite(n) && n >= 1.2 && n <= 2.4) cfg.lineHeight = n.toFixed(1);
        }
      }
    }
  } catch (_) {}
  return cfg;
}

app.on('browser-window-created', (_event, win) => {
  win.webContents.on('console-message', (_e, ...args) => {
    const msg =
      args.length === 1 && args[0] && typeof args[0] === 'object' ? args[0].message : args[1];
    if (typeof msg === 'string' && msg.startsWith('AG_PERSIAN_RTL_SAVE|')) {
      try {
        const next = JSON.parse(msg.slice('AG_PERSIAN_RTL_SAVE|'.length));
        if (next && typeof next === 'object') {
          let existing = {};
          try {
            if (fs.existsSync(CONFIG_FILE)) {
              existing = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
            }
          } catch (_) {}
          fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...existing, ...next }, null, 2), 'utf8');
        }
      } catch (_) {}
    }
  });

  const inject = () => {
    try {
      const url = win.webContents.getURL() || '';
      if (
        !url.includes('workbench') &&
        !url.includes('jetski') &&
        !url.endsWith('.html') &&
        !/^https?:\/\/(127\.0\.0\.1|localhost):\d+/i.test(url)
      ) {
        return;
      }
      const clientPath = path.join(__dirname, 'ag-persian-rtl-client.js');
      if (!fs.existsSync(clientPath)) return;

      let code = fs.readFileSync(clientPath, 'utf8');
      const cfgJson = JSON.stringify(readConfig());
      const fontBase64 = getFontBase64();
      code = code
        .replace("'__FONT_BASE64__'", () => JSON.stringify(fontBase64))
        .replace('/* __RTL_CONFIG_START__ */ null /* __RTL_CONFIG_END__ */', () => cfgJson);

      void win.webContents.executeJavaScript(code).catch(() => {});
    } catch (_) {}
  };

  win.webContents.on('dom-ready', inject);
  win.webContents.on('did-finish-load', inject);
});
`
}

func patchDesktopAsar(srcAsar, destAsar string, clientJS, fontBytes []byte) (*AsarVerifyResult, error) {
	utilsBytes, err := readAsarFile(srcAsar, "dist/utils.js")
	if err != nil {
		return nil, err
	}
	utilsRaw := string(utilsBytes)
	if strings.Contains(utilsRaw, desktopStartMarker) {
		return nil, errors.New("source ASAR already contains AG_PERSIAN_RTL hook")
	}

	const anchor = "void win.loadURL(url);"
	anchorIdx := strings.Index(utilsRaw, anchor)
	if anchorIdx == -1 {
		return nil, fmt.Errorf("could not locate %q inside dist/utils.js", anchor)
	}

	patchedUtils := utilsRaw[:anchorIdx] + buildDesktopUtilsHook() + "\n    " + utilsRaw[anchorIdx:]
	if len(clientJS) == 0 {
		clientJS = embeddedClientJS
	}

	addMap := map[string][]byte{
		"dist/ag-persian-rtl-client.js": clientJS,
	}
	if len(fontBytes) > 0 {
		addMap["dist/Vazirmatn-Variable.woff2"] = fontBytes
	}

	return patchAsar(srcAsar, destAsar, map[string][]byte{"dist/utils.js": []byte(patchedUtils)}, addMap)
}

func resolveCleanDesktopBase(paths AppPaths) (string, error) {
	current := inspectDesktopAsar(paths.DesktopAsar)
	if !current.Exists {
		return "", fmt.Errorf("app.asar was not found: %s", paths.DesktopAsar)
	}
	origBackup := paths.DesktopAsar + ".persian-rtl.orig"

	if current.IsClean {
		if err := copyFile(paths.DesktopAsar, origBackup); err != nil {
			return "", err
		}
		return origBackup, nil
	}

	if fileExists(origBackup) {
		info := inspectDesktopAsar(origBackup)
		if info.IsClean && info.Version == current.Version {
			return origBackup, nil
		}
	}

	candidates := []string{
		paths.DesktopAsar + ".agybak",
		paths.DesktopAsar + ".old",
		paths.DesktopAsar + ".bak",
	}
	for _, cand := range candidates {
		if !fileExists(cand) {
			continue
		}
		info := inspectDesktopAsar(cand)
		if info.IsClean && info.Version == current.Version {
			if err := copyFile(cand, origBackup); err != nil {
				return "", err
			}
			return origBackup, nil
		}
	}

	return "", fmt.Errorf("could not find a clean matching backup (v%s) for app.asar; please repair or reinstall Antigravity", current.Version)
}

func ensureHtmlFontSrcData(htmlPath string) error {
	if !fileExists(htmlPath) {
		return nil
	}
	raw, err := os.ReadFile(htmlPath)
	if err != nil {
		return err
	}
	content := string(raw)
	loc := fontSrcBlockRe.FindStringIndex(content)
	if loc == nil {
		return nil
	}
	section := content[loc[0]:loc[1]]
	if strings.Contains(section, "data:") {
		return nil
	}

	backupPath := htmlPath + ".persian-rtl.orig"
	if !fileExists(backupPath) {
		if err := copyFile(htmlPath, backupPath); err != nil {
			return err
		}
	}
	updatedSection := selfTokenRe.ReplaceAllString(section, "'self'\n\t\t\t\t\tdata:")
	updated := content[:loc[0]] + updatedSection + content[loc[1]:]
	return os.WriteFile(htmlPath, []byte(updated), 0o644)
}

func installDesktop(paths AppPaths) error {
	if !fileExists(paths.DesktopAsar) {
		fmt.Println("[SKIP] Antigravity Desktop was not found on this machine.")
		return nil
	}
	if isProcessRunning("Antigravity.exe") {
		return errors.New("Antigravity Desktop is currently running. Close it completely first and try again")
	}
	cleanBase, err := resolveCleanDesktopBase(paths)
	if err != nil {
		return err
	}
	res, err := patchDesktopAsar(cleanBase, paths.DesktopAsar, embeddedClientJS, embeddedVazirFont)
	if err != nil {
		return err
	}
	st, _ := os.Stat(paths.DesktopAsar)
	sizeMB := float64(st.Size()) / (1024.0 * 1024.0)
	fmt.Printf("[OK] Antigravity Desktop patched (size: %.2f MB | unpacked entries preserved: %d).\n", sizeMB, res.UnpackedCount)
	return nil
}

func installIde(paths AppPaths) error {
	mainJsPath := filepath.Join(paths.IdeOutDir, "main.js")
	if !fileExists(mainJsPath) {
		fmt.Println("[SKIP] Antigravity IDE was not found on this machine.")
		return nil
	}
	if isProcessRunning("Antigravity IDE.exe") {
		return errors.New("Antigravity IDE is currently running. Close it completely first and try again")
	}

	for _, oldFile := range []string{"antigravity-rtl-main.js", "antigravity-rtl-client.js"} {
		_ = os.Remove(filepath.Join(paths.IdeOutDir, oldFile))
	}

	rawMain, err := os.ReadFile(mainJsPath)
	if err != nil {
		return err
	}
	cleanMain := oldIdeImportRe.ReplaceAllString(string(rawMain), "")
	cleanMain = ourIdeImportRe.ReplaceAllString(cleanMain, "")

	mainBackupPath := filepath.Join(paths.IdeOutDir, "main.js.persian-rtl.orig")
	if prevBak, err := os.ReadFile(mainBackupPath); err != nil || string(prevBak) != cleanMain {
		if err := os.WriteFile(mainBackupPath, []byte(cleanMain), 0o644); err != nil {
			return err
		}
	}

	if err := os.WriteFile(mainJsPath, []byte(ideImportLine+"\n"+cleanMain), 0o644); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(paths.IdeOutDir, "ag-persian-rtl-main.js"), []byte(buildIdeMainHook()), 0o644); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(paths.IdeOutDir, "ag-persian-rtl-client.js"), embeddedClientJS, 0o644); err != nil {
		return err
	}

	ideFontPath := filepath.Join(paths.IdeOutDir, "Vazirmatn-Variable.woff2")
	if len(embeddedVazirFont) > 0 && !fileExists(ideFontPath) {
		if err := os.WriteFile(ideFontPath, embeddedVazirFont, 0o644); err != nil {
			return err
		}
	}

	workbenchDir := filepath.Join(paths.IdeOutDir, "vs", "code", "electron-browser", "workbench")
	for _, htmlName := range []string{"workbench.html", "workbench-jetski-agent.html"} {
		if err := ensureHtmlFontSrcData(filepath.Join(workbenchDir, htmlName)); err != nil {
			return err
		}
	}

	fmt.Println("[OK] Antigravity IDE patched (legacy patch cleaned up).")
	return nil
}

func uninstallDesktop(paths AppPaths) error {
	if !fileExists(paths.DesktopAsar) {
		return nil
	}
	if isProcessRunning("Antigravity.exe") {
		return errors.New("Antigravity Desktop is currently running. Close it completely first and try again")
	}
	origBackup := paths.DesktopAsar + ".persian-rtl.orig"
	if fileExists(origBackup) {
		if _, err := verifyAsarIntegrity(origBackup); err != nil {
			return err
		}
		if err := copyFile(origBackup, paths.DesktopAsar); err != nil {
			return err
		}
		fmt.Println("[OK] Antigravity Desktop restored to original backup.")
	} else {
		fmt.Println("[!] Original backup app.asar.persian-rtl.orig was not found for Desktop.")
	}
	return nil
}

func uninstallIde(paths AppPaths) error {
	mainJsPath := filepath.Join(paths.IdeOutDir, "main.js")
	if !fileExists(mainJsPath) {
		return nil
	}
	if isProcessRunning("Antigravity IDE.exe") {
		return errors.New("Antigravity IDE is currently running. Close it completely first and try again")
	}

	mainBackupPath := filepath.Join(paths.IdeOutDir, "main.js.persian-rtl.orig")
	if fileExists(mainBackupPath) {
		if err := copyFile(mainBackupPath, mainJsPath); err != nil {
			return err
		}
	} else if raw, err := os.ReadFile(mainJsPath); err == nil {
		cleanMain := ourIdeImportRe.ReplaceAllString(string(raw), "")
		if err := os.WriteFile(mainJsPath, []byte(cleanMain), 0o644); err != nil {
			return err
		}
	}

	for _, f := range []string{"ag-persian-rtl-main.js", "ag-persian-rtl-client.js"} {
		_ = os.Remove(filepath.Join(paths.IdeOutDir, f))
	}

	workbenchDir := filepath.Join(paths.IdeOutDir, "vs", "code", "electron-browser", "workbench")
	for _, htmlName := range []string{"workbench.html", "workbench-jetski-agent.html"} {
		origHtml := filepath.Join(workbenchDir, htmlName+".persian-rtl.orig")
		targetHtml := filepath.Join(workbenchDir, htmlName)
		if fileExists(origHtml) {
			if err := copyFile(origHtml, targetHtml); err == nil {
				_ = os.Remove(origHtml)
			}
		}
	}

	fmt.Println("[OK] Antigravity IDE restored to original state.")
	return nil
}

func printStatus(paths AppPaths) {
	desktop := inspectDesktopAsar(paths.DesktopAsar)
	ide := inspectIdeOut(paths.IdeOutDir, paths.IdeAppDir)

	fmt.Println("=== Antigravity Persian RTL Installer (@kolandjs1) ===")
	fmt.Println("GitHub: https://github.com/Kolandone/antigravity-persian-rtl")
	fmt.Println("")

	if !desktop.Exists {
		fmt.Println("1) Antigravity Desktop: Not found")
	} else {
		var tags []string
		if desktop.HasOurs {
			tags = append(tags, "Installed (Antigravity Persian RTL)")
		}
		if desktop.HasPersianGravity {
			tags = append(tags, "Legacy patch: Persian Gravity")
		}
		if desktop.HasOldMmnaderi {
			tags = append(tags, "Legacy patch: mmnaderi/antigravity-rtl")
		}
		if desktop.IsClean {
			tags = append(tags, "Clean (unpatched)")
		}
		sizeMB := float64(desktop.Size) / (1024.0 * 1024.0)
		fmt.Printf("1) Antigravity Desktop v%s (%.2f MB): %s\n", desktop.Version, sizeMB, strings.Join(tags, " + "))
		fmt.Printf("   Path: %s\n", paths.DesktopAsar)
	}

	if !ide.Exists {
		fmt.Println("2) Antigravity IDE: Not found")
	} else {
		var tags []string
		if ide.HasOurs {
			tags = append(tags, "Installed (Antigravity Persian RTL)")
		}
		if ide.HasOldMmnaderi {
			tags = append(tags, "Legacy patch: mmnaderi/antigravity-rtl")
		}
		if !ide.HasOurs && !ide.HasOldMmnaderi {
			tags = append(tags, "Clean (unpatched)")
		}
		fmt.Printf("2) Antigravity IDE v%s: %s\n", ide.Version, strings.Join(tags, " + "))
		fmt.Printf("   Path: %s\n", paths.IdeOutDir)
	}
}

func readLine(r *bufio.Reader) string {
	line, _ := r.ReadString('\n')
	return strings.TrimSpace(line)
}

func runInteractiveMenu(paths AppPaths) error {
	reader := bufio.NewReader(os.Stdin)
	defer func() {
		fmt.Print("\nPress Enter to exit...")
		_, _ = reader.ReadString('\n')
	}()

	printStatus(paths)
	desktopRunning := isProcessRunning("Antigravity.exe")
	ideRunning := isProcessRunning("Antigravity IDE.exe")
	if desktopRunning || ideRunning {
		var active []string
		if desktopRunning {
			active = append(active, "Antigravity Desktop")
		}
		if ideRunning {
			active = append(active, "Antigravity IDE")
		}
		fmt.Printf("Running: %s\n", strings.Join(active, " / "))
	} else {
		fmt.Println("Running: None (all apps closed)")
	}

	fmt.Println("")
	fmt.Println("[1] Install / Update Persian RTL")
	fmt.Println("[2] Uninstall & Restore Original")
	fmt.Println("[3] Exit")
	fmt.Print("\nSelect an option (1/2/3): ")

	choice := readLine(reader)
	if choice != "1" && choice != "2" {
		return nil
	}

	deskNow := isProcessRunning("Antigravity.exe")
	ideNow := isProcessRunning("Antigravity IDE.exe")
	closedDesktop := false

	if deskNow || ideNow {
		fmt.Print("App is currently running (possibly in System Tray). Close it automatically and continue? (y/n): ")
		ans := strings.ToLower(readLine(reader))
		if ans != "y" && ans != "yes" {
			fmt.Println("Cancelled. Please close Antigravity completely and try again.")
			return nil
		}
		if deskNow {
			if !closeRunningProcess("Antigravity.exe") {
				return errors.New("failed to close Antigravity.exe automatically")
			}
			closedDesktop = true
		}
		if ideNow {
			if !closeRunningProcess("Antigravity IDE.exe") {
				return errors.New("failed to close Antigravity IDE.exe automatically")
			}
		}
	}

	if choice == "1" {
		if err := installDesktop(paths); err != nil {
			return err
		}
		if err := installIde(paths); err != nil {
			return err
		}
	} else {
		if err := uninstallDesktop(paths); err != nil {
			return err
		}
		if err := uninstallIde(paths); err != nil {
			return err
		}
	}

	if closedDesktop {
		fmt.Print("Relaunch Antigravity Desktop now? (y/n): ")
		ans := strings.ToLower(readLine(reader))
		if ans == "y" || ans == "yes" {
			if relaunchDesktop(paths) {
				fmt.Println("[OK] Antigravity Desktop relaunched.")
			}
		}
	}
	return nil
}

func parseCLIArgs(args []string) (command, target string) {
	command = "menu"
	target = "all"
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case arg == "install" || arg == "uninstall" || arg == "status" || arg == "menu":
			command = arg
		case arg == "--target" && i+1 < len(args):
			i++
			target = args[i]
		case strings.HasPrefix(arg, "--target="):
			target = strings.TrimPrefix(arg, "--target=")
		}
	}
	return command, target
}

func main() {
	command, target := parseCLIArgs(os.Args[1:])
	paths := getDefaultPaths()

	var err error
	switch command {
	case "menu":
		err = runInteractiveMenu(paths)
	case "status":
		printStatus(paths)
	case "install":
		if target == "all" || target == "desktop" {
			err = installDesktop(paths)
		}
		if err == nil && (target == "all" || target == "ide") {
			err = installIde(paths)
		}
	case "uninstall":
		if target == "all" || target == "desktop" {
			err = uninstallDesktop(paths)
		}
		if err == nil && (target == "all" || target == "ide") {
			err = uninstallIde(paths)
		}
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "[ERROR] %v\n", err)
		os.Exit(1)
	}
}
