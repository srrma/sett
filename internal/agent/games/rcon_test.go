package games

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"testing"
	"time"
)

// fakeRcon speaks the Source RCON protocol well enough to prove the client.
func fakeRcon(t *testing.T, password, reply string) (host string, port int) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		authed := false
		for {
			var size int32
			if err := binary.Read(conn, binary.LittleEndian, &size); err != nil {
				return
			}
			buf := make([]byte, size)
			if _, err := io.ReadFull(conn, buf); err != nil {
				return
			}
			id := int32(binary.LittleEndian.Uint32(buf[0:4]))
			kind := int32(binary.LittleEndian.Uint32(buf[4:8]))
			body := string(buf[8 : len(buf)-2])
			switch {
			case kind == rconTypeAuth:
				if body != password {
					_ = writeRconPacket(conn, -1, rconTypeAuth, "")
					return
				}
				authed = true
				_ = writeRconPacket(conn, id, rconTypeAuth, "")
			case kind == rconTypeCommand && authed:
				_ = writeRconPacket(conn, id, rconTypeResponse, reply)
				_ = writeRconPacket(conn, id, rconTypeResponse, "")
				return
			}
		}
	}()
	addr := listener.Addr().(*net.TCPAddr)
	return "127.0.0.1", addr.Port
}

func TestRconSocket(t *testing.T) {
	host, port := fakeRcon(t, "secret", "players online: 2")
	target := RconTarget{Transport: "socket", Host: host, Port: port, Password: "secret"}
	reply, err := RconOne(context.Background(), target, "list")
	if err != nil {
		t.Fatal(err)
	}
	if reply != "players online: 2" {
		t.Fatalf("reply = %q", reply)
	}
}

func TestRconBadPassword(t *testing.T) {
	host, port := fakeRcon(t, "secret", "never")
	target := RconTarget{Transport: "socket", Host: host, Port: port, Password: "wrong"}
	if _, err := RconOne(context.Background(), target, "list"); err == nil {
		t.Fatal("a bad password was accepted")
	}
}

func TestRconRetry(t *testing.T) {
	host, port := fakeRcon(t, "secret", "ok")
	target := RconTarget{Transport: "socket", Host: host, Port: port, Password: "secret"}
	attempts := 0
	reply, err := RconWithRetry(context.Background(), target, "list", func(time.Duration) { attempts++ })
	if err != nil || reply != "ok" {
		t.Fatalf("reply = %q err = %v", reply, err)
	}
	if attempts != 0 {
		t.Fatalf("a successful call retried %d times", attempts)
	}
}
