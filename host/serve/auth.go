// The cryptography serve/serve.rey needs for users (EXTENSIONS.md,
// "Users"): password hashes, and signed session cookies. Everything else
// about users (who may do what, the forms, the pages) is serve.rey's.
package main

import (
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"os"
	"strconv"
	"strings"

	"go.starlark.net/starlark"
)

const pbkdf2Iterations = 200000

var b64 = base64.RawURLEncoding

// hash_password(password): "pbkdf2_sha256$<iterations>$<salt>$<hash>",
// with a random salt.
func hashPassword(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	var pw string
	if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 1, &pw); err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	rand.Read(salt)
	key, err := pbkdf2.Key(sha256.New, pw, salt, pbkdf2Iterations, 32)
	if err != nil {
		return nil, err
	}
	return starlark.String(fmt.Sprintf("pbkdf2_sha256$%d$%s$%s", pbkdf2Iterations, b64.EncodeToString(salt), b64.EncodeToString(key))), nil
}

// check_password(password, hash): does password have that hash?
func checkPassword(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	var pw, encoded string
	if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 2, &pw, &encoded); err != nil {
		return nil, err
	}
	parts := strings.Split(encoded, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2_sha256" {
		return starlark.False, nil
	}
	n, err1 := strconv.Atoi(parts[1])
	salt, err2 := b64.DecodeString(parts[2])
	want, err3 := b64.DecodeString(parts[3])
	if err1 != nil || err2 != nil || err3 != nil || n < 1 || n > 10000000 {
		return starlark.False, nil
	}
	key, err := pbkdf2.Key(sha256.New, pw, salt, n, len(want))
	if err != nil {
		return starlark.False, nil
	}
	return starlark.Bool(subtle.ConstantTimeCompare(key, want) == 1), nil
}

// signer signs text with a secret key (HMAC-SHA256).
type signer struct{ key []byte }

// newSigner: the key of file path, made (random) if there is none; with
// path "", a random key for this run only.
func newSigner(path string) (*signer, error) {
	if path == "" {
		key := make([]byte, 32)
		rand.Read(key)
		return &signer{key}, nil
	}
	if data, err := os.ReadFile(path); err == nil {
		key, err := hex.DecodeString(strings.TrimSpace(string(data)))
		if err != nil || len(key) < 16 {
			return nil, fmt.Errorf("%s: not a secret key (hex)", path)
		}
		return &signer{key}, nil
	}
	key := make([]byte, 32)
	rand.Read(key)
	if err := os.WriteFile(path, []byte(hex.EncodeToString(key)+"\n"), 0600); err != nil {
		return nil, err
	}
	return &signer{key}, nil
}

func (s *signer) mac(text string) string {
	m := hmac.New(sha256.New, s.key)
	m.Write([]byte(text))
	return b64.EncodeToString(m.Sum(nil))
}

// sign(text): text and its signature, for a cookie.
func (s *signer) sign(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	var text string
	if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 1, &text); err != nil {
		return nil, err
	}
	return starlark.String(b64.EncodeToString([]byte(text)) + "." + s.mac(text)), nil
}

// unsign(token): the text sign made token of, or None if it didn't.
func (s *signer) unsign(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	var token string
	if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 1, &token); err != nil {
		return nil, err
	}
	enc, sig, ok := strings.Cut(token, ".")
	text, err := b64.DecodeString(enc)
	if !ok || err != nil || !hmac.Equal([]byte(sig), []byte(s.mac(string(text)))) {
		return starlark.None, nil
	}
	return starlark.String(text), nil
}
