// The cryptography serve/serve.ray needs for users (EXTENSIONS.md,
// "Users"): password hashes, and signed session cookies. Everything else
// about users (who may do what, the forms, the pages) is serve.ray's.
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
	"sync"
)

const pbkdf2Iterations = 200000

var b64 = base64.RawURLEncoding

// hash_password(password): "pbkdf2_sha256$<iterations>$<salt>$<hash>",
// with a random salt.
func hashPassword(pw string) (string, error) {
	salt := make([]byte, 16)
	rand.Read(salt)
	key, err := pbkdf2.Key(sha256.New, pw, salt, pbkdf2Iterations, 32)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("pbkdf2_sha256$%d$%s$%s", pbkdf2Iterations, b64.EncodeToString(salt), b64.EncodeToString(key)), nil
}

// check_password(password, hash): does password have that hash?
func checkPassword(pw, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2_sha256" {
		return false
	}
	n, err1 := strconv.Atoi(parts[1])
	salt, err2 := b64.DecodeString(parts[2])
	want, err3 := b64.DecodeString(parts[3])
	if err1 != nil || err2 != nil || err3 != nil || n < 1 || n > 10000000 {
		return false
	}
	key, err := pbkdf2.Key(sha256.New, pw, salt, n, len(want))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(key, want) == 1
}

// signer signs text with a secret key (HMAC-SHA256).
type signer struct {
	mu  sync.Mutex
	key []byte // under mu: it may be replaced
}

// newSigner: the key of file path, made (random) if there is none; with
// path "", a random key for this run only.
func newSigner(path string) (*signer, error) {
	if path == "" {
		key := make([]byte, 32)
		rand.Read(key)
		return &signer{key: key}, nil
	}
	if data, err := os.ReadFile(path); err == nil {
		key, err := hex.DecodeString(strings.TrimSpace(string(data)))
		if err != nil || len(key) < 16 {
			return nil, fmt.Errorf("%s: not a secret key (hex)", path)
		}
		return &signer{key: key}, nil
	}
	key := make([]byte, 32)
	rand.Read(key)
	if err := os.WriteFile(path, []byte(hex.EncodeToString(key)+"\n"), 0600); err != nil {
		return nil, err
	}
	return &signer{key: key}, nil
}

// replace has the key be the one given (hex), also in the file at path.
func (s *signer) replace(path, key string) error {
	k, err := hex.DecodeString(key)
	if err != nil {
		return err
	}
	if err := writeSynced(path, []byte(key+"\n")); err != nil { // (made 0600: writeSynced)
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.key = k
	return nil
}

func (s *signer) mac(text string) string {
	s.mu.Lock()
	m := hmac.New(sha256.New, s.key)
	s.mu.Unlock()
	m.Write([]byte(text))
	return b64.EncodeToString(m.Sum(nil))
}

// sign(text): text and its signature, for a cookie.
func (s *signer) sign(text string) string {
	return b64.EncodeToString([]byte(text)) + "." + s.mac(text)
}

// unsign(token): the text sign made token of, and whether it did.
func (s *signer) unsign(token string) (string, bool) {
	enc, sig, ok := strings.Cut(token, ".")
	text, err := b64.DecodeString(enc)
	if !ok || err != nil || !hmac.Equal([]byte(sig), []byte(s.mac(string(text)))) {
		return "", false
	}
	return string(text), true
}
