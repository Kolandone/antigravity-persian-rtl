package main

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func buildSyntheticAsar(t *testing.T, dest string) {
	t.Helper()
	pkg := []byte(`{"name":"test"}`)
	fileA := []byte(`console.log("hello");` + "\n")
	fileB := []byte("متن فارسی یک\n")

	szPkg := int64(len(pkg))
	offPkg := "0"
	szA := int64(len(fileA))
	offA := strconv.FormatInt(szPkg, 10)
	szZero := int64(0)
	offZero := strconv.FormatInt(szPkg+szA, 10)
	szB := int64(len(fileB))
	offB := strconv.FormatInt(szPkg+szA, 10)
	szUnpacked := int64(123)

	header := AsarNode{
		Files: map[string]*AsarNode{
			"package.json": {
				Size:      &szPkg,
				Offset:    &offPkg,
				Integrity: computeAsarIntegrity(pkg),
			},
			"empty_dir": {
				Files: map[string]*AsarNode{},
			},
			"nested": {
				Files: map[string]*AsarNode{
					"a.js": {
						Size:      &szA,
						Offset:    &offA,
						Integrity: computeAsarIntegrity(fileA),
					},
					"empty.txt": {
						Size:      &szZero,
						Offset:    &offZero,
						Integrity: computeAsarIntegrity(nil),
					},
					"native.node": {
						Size:      &szUnpacked,
						Unpacked:  true,
						Integrity: computeAsarIntegrity([]byte("abc")),
					},
					"sym.lnk": {
						Link: "a.js",
					},
				},
			},
			"فایل": {
				Files: map[string]*AsarNode{
					"متن.txt": {
						Size:      &szB,
						Offset:    &offB,
						Integrity: computeAsarIntegrity(fileB),
					},
				},
			},
		},
	}

	jsonBytes, err := encodeJSONNoEscape(header)
	if err != nil {
		t.Fatal(err)
	}
	alignedLen := ((len(jsonBytes) + 3) / 4) * 4
	pad := make([]byte, alignedLen-len(jsonBytes))

	hdr := make([]byte, 16)
	binary.LittleEndian.PutUint32(hdr[0:4], 4)
	binary.LittleEndian.PutUint32(hdr[4:8], uint32(alignedLen+8))
	binary.LittleEndian.PutUint32(hdr[8:12], uint32(alignedLen+4))
	binary.LittleEndian.PutUint32(hdr[12:16], uint32(len(jsonBytes)))

	var out bytes.Buffer
	out.Write(hdr)
	out.Write(jsonBytes)
	out.Write(pad)
	out.Write(pkg)
	out.Write(fileA)
	out.Write(fileB)

	if err := os.WriteFile(dest, out.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestAsarSyntheticRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	src := filepath.Join(tmp, "src.asar")
	dst := filepath.Join(tmp, "dst.asar")
	buildSyntheticAsar(t, src)

	res, err := patchAsar(
		src,
		dst,
		map[string][]byte{"nested/a.js": []byte(`console.log("patched");` + "\n")},
		map[string][]byte{"extra/rtl.js": []byte("export const ok = true;\n")},
	)
	if err != nil {
		t.Fatalf("patchAsar failed: %v", err)
	}
	if res.UnpackedCount != 1 || res.SymlinkCount != 1 || res.PackedCount != 5 {
		t.Fatalf("unexpected counts: %+v", res)
	}

	if got, err := readAsarFile(dst, "nested/a.js"); err != nil || string(got) != `console.log("patched");`+"\n" {
		t.Fatalf("unexpected nested/a.js: %q (%v)", got, err)
	}
	if got, err := readAsarFile(dst, "nested/empty.txt"); err != nil || len(got) != 0 {
		t.Fatalf("unexpected nested/empty.txt: len=%d (%v)", len(got), err)
	}
	if got, err := readAsarFile(dst, "extra/rtl.js"); err != nil || string(got) != "export const ok = true;\n" {
		t.Fatalf("unexpected extra/rtl.js: %q (%v)", got, err)
	}
	if got, err := readAsarFile(dst, "فایل/متن.txt"); err != nil || string(got) != "متن فارسی یک\n" {
		t.Fatalf("unexpected unicode entry: %q (%v)", got, err)
	}

	info, err := readAsarHeader(dst)
	if err != nil {
		t.Fatal(err)
	}
	if emptyDir := resolveEntry(info.Header, "empty_dir"); emptyDir == nil || emptyDir.Files == nil {
		t.Fatalf("empty_dir lost its files map: %+v", emptyDir)
	}
	if unpacked := resolveEntry(info.Header, "nested/native.node"); unpacked == nil || !unpacked.Unpacked || unpacked.Offset != nil {
		t.Fatalf("unpacked entry corrupted: %+v", unpacked)
	}
	if sym := resolveEntry(info.Header, "nested/sym.lnk"); sym == nil || sym.Link != "a.js" {
		t.Fatalf("symlink entry corrupted: %+v", sym)
	}
}

func TestDryRunPatchDesktopAsarRealBackup(t *testing.T) {
	localAppData := os.Getenv("LOCALAPPDATA")
	if localAppData == "" {
		home, _ := os.UserHomeDir()
		localAppData = filepath.Join(home, "AppData", "Local")
	}
	agybak := filepath.Join(localAppData, "Programs", "antigravity", "resources", "app.asar.agybak")
	if _, err := os.Stat(agybak); err != nil {
		t.Skip("app.asar.agybak not present; skipping real dry-run")
	}

	tmp := t.TempDir()
	tmpSrc := filepath.Join(tmp, "app.asar.orig")
	tmpDst := filepath.Join(tmp, "app.asar")
	if err := copyFile(agybak, tmpSrc); err != nil {
		t.Fatal(err)
	}

	origVer, err := verifyAsarIntegrity(tmpSrc)
	if err != nil {
		t.Fatalf("verify orig failed: %v", err)
	}
	if origVer.UnpackedCount != 377 {
		t.Fatalf("expected 377 unpacked entries, got %d", origVer.UnpackedCount)
	}

	patchVer, err := patchDesktopAsar(tmpSrc, tmpDst, embeddedClientJS, embeddedVazirFont)
	if err != nil {
		t.Fatalf("patchDesktopAsar failed: %v", err)
	}
	if patchVer.UnpackedCount != 377 {
		t.Fatalf("expected 377 unpacked entries after patch, got %d", patchVer.UnpackedCount)
	}

	if _, err := verifyAsarIntegrity(tmpDst); err != nil {
		t.Fatalf("verify patched failed: %v", err)
	}

	st, err := os.Stat(tmpDst)
	if err != nil {
		t.Fatal(err)
	}
	if st.Size() >= int64(7.5*1024*1024) {
		t.Fatalf("patched ASAR bloated unexpectedly: %d bytes", st.Size())
	}

	utilsBytes, err := readAsarFile(tmpDst, "dist/utils.js")
	if err != nil || !strings.Contains(string(utilsBytes), desktopStartMarker) {
		t.Fatalf("dist/utils.js missing marker (%v)", err)
	}
	clientBytes, err := readAsarFile(tmpDst, "dist/ag-persian-rtl-client.js")
	if err != nil || len(clientBytes) == 0 {
		t.Fatalf("dist/ag-persian-rtl-client.js missing (%v)", err)
	}
	fontBytes, err := readAsarFile(tmpDst, "dist/Vazirmatn-Variable.woff2")
	if err != nil || len(fontBytes) != len(embeddedVazirFont) {
		t.Fatalf("dist/Vazirmatn-Variable.woff2 mismatch (%v)", err)
	}
}
