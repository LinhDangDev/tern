package tern

import (
	"bytes"
	"io"
	"sync/atomic"
	"testing"
	"time"
)

// badValues are parameter values that would break the framing.
var badValues = []string{
	"image/png\x1b\\\x1b]52;c;ZGF0YQ==\x07",
	"text/plain; charset=utf-8",
	"a;b",
	"a b",
	"a\nb",
	"a\x7f",
	"é",
}

func TestEncodeRefusesBytesThatBreakTheFraming(t *testing.T) {
	for _, v := range badValues {
		if out := Encode("b", []Param{{"mime", v}}, nil, 100, "1"); out != nil {
			t.Errorf("value %q: %q", v, out)
		}
		if out, _, err := EncodeBlob([]byte("hi"), v, 100, "1"); err == nil {
			t.Errorf("mime %q: %q", v, out)
		}
		if out := Encode(v, nil, nil, 100, "1"); out != nil {
			t.Errorf("verb %q: %q", v, out)
		}
		if out := Encode("f", nil, []byte("0123456789"), 5, v); out != nil {
			t.Errorf("chunk %q: %q", v, out)
		}
	}
	for _, k := range []string{"", "a=b", "a.b", "a\x1b"} {
		if out := Encode("b", []Param{{k, "v"}}, nil, 100, "1"); out != nil {
			t.Errorf("key %q: %q", k, out)
		}
	}
	if out := Encode("", nil, nil, 100, "1"); out != nil {
		t.Errorf("empty verb: %q", out)
	}
}

func TestEncodedParametersAreReadBack(t *testing.T) {
	params := []Param{{"mime", "image/svg+xml"}, {"x-1_Y", "a=b"}, {"empty", ""}}
	out := Encode("b", params, []byte("aGk="), 100, "1")
	inner := bytes.TrimSuffix(bytes.TrimPrefix(out, []byte("\x1b_tsp;")), []byte("\x1b\\"))
	m, ok := SplitMessage(inner)
	if !ok || m.Verb != "b" || string(m.Body) != "aGk=" || len(m.Params) != len(params) {
		t.Fatalf("%v %v", ok, m)
	}
	for i, p := range params {
		if m.Params[i] != p {
			t.Errorf("parameter %d: %v, want %v", i, m.Params[i], p)
		}
	}
}

// countingWriter counts the bytes written through it.
type countingWriter struct {
	io.Writer
	n atomic.Int64
}

func (w *countingWriter) Write(b []byte) (int, error) {
	n, err := w.Writer.Write(b)
	w.n.Add(int64(n))
	return n, err
}

func TestRefusedBlobIsNotSent(t *testing.T) {
	ft, opts := newTerm(t)
	out := &countingWriter{Writer: opts.Out}
	opts.Out = out
	s := connect(t, ft, opts)
	before := out.n.Load()
	if _, err := s.Blob([]byte("hello"), "text/plain; charset=utf-8"); err == nil {
		t.Fatal("no error")
	}
	if n := out.n.Load() - before; n != 0 {
		t.Fatalf("the refused blob wrote %d bytes", n)
	}
	if _, err := s.Blob([]byte("hello"), "text/plain"); err != nil {
		t.Fatal(err)
	}
	select {
	case m := <-ft.msgs:
		if m.verb != VerbBlob || m.body != "aGVsbG8=" {
			t.Fatalf("blob %v", m)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no blob")
	}
}
