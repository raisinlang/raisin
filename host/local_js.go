package main

import (
	"syscall/js"
	"time"
	_ "time/tzdata"
)

// Compiled to Wasm (web/build.mjs), raisinhost has the browser's time zone.
// Go takes only its offset from there, and would call it "UTC-5".
func init() {
	zone := js.Global().Get("Intl").Get("DateTimeFormat").New().Call("resolvedOptions").Get("timeZone").String()
	if loc, err := time.LoadLocation(zone); err == nil {
		time.Local = loc
	}
}
