// Package games holds the game-server primitives the agent runs: RCON, the
// document editor for config files, and backups.
package games

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os/exec"
	"strconv"
	"time"
)

// Sending one command to a running game, however that game listens. Socket
// RCON reaches the container over the bridge network (never a published
// port); exec RCON runs the client the image already ships.

const RconTimeout = 5 * time.Second

type RconTarget struct {
	Transport   string // socket, exec
	Host        string
	Port        int
	Password    string
	ContainerID string
	Args        []string
}

var ErrRconNoAnswer = errors.New("The game did not answer its console. It may still be starting.")

// One connect, one command, close: RCON sessions are cheap and must not linger.
func RconOne(ctx context.Context, target RconTarget, command string) (string, error) {
	if target.Transport == "exec" {
		runCtx, cancel := context.WithTimeout(ctx, RconTimeout+2*time.Second)
		defer cancel()
		args := append([]string{"exec", target.ContainerID}, target.Args...)
		args = append(args, command)
		out, err := exec.CommandContext(runCtx, "docker", args...).Output()
		if err != nil {
			return "", ErrRconNoAnswer
		}
		return string(out), nil
	}
	return rconSocket(target.Host, target.Port, target.Password, command)
}

const (
	rconTypeResponse = 0
	rconTypeCommand  = 2
	rconTypeAuth     = 3
)

func rconSocket(host string, port int, password, command string) (string, error) {
	address := net.JoinHostPort(host, strconv.Itoa(port))
	conn, err := net.DialTimeout("tcp", address, RconTimeout)
	if err != nil {
		return "", ErrRconNoAnswer
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(RconTimeout))

	if err := writeRconPacket(conn, 1, rconTypeAuth, password); err != nil {
		return "", ErrRconNoAnswer
	}
	id, _, err := readRconPacket(conn)
	if err != nil || id == -1 {
		return "", ErrRconNoAnswer
	}
	if err := writeRconPacket(conn, 2, rconTypeCommand, command); err != nil {
		return "", ErrRconNoAnswer
	}
	var reply string
	for {
		id, _, body, err := readRconPacketFull(conn)
		if err != nil {
			if errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) {
				break
			}
			if len(reply) > 0 {
				break
			}
			return "", ErrRconNoAnswer
		}
		if id == 2 {
			reply += body
			// Source servers send an empty terminator packet; a short read or
			// an empty body means the answer is complete.
			if body == "" {
				break
			}
			// Some servers send no terminator at all. Wait a moment for any
			// further packet instead of holding the socket for the full timeout.
			_ = conn.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
		}
	}
	return reply, nil
}

func writeRconPacket(writer io.Writer, id, kind int32, body string) error {
	size := int32(4 + 4 + len(body) + 2)
	packet := make([]byte, 0, 4+int(size))
	packet = binary.LittleEndian.AppendUint32(packet, uint32(size))
	packet = binary.LittleEndian.AppendUint32(packet, uint32(id))
	packet = binary.LittleEndian.AppendUint32(packet, uint32(kind))
	packet = append(packet, body...)
	packet = append(packet, 0, 0)
	_, err := writer.Write(packet)
	return err
}

func readRconPacket(reader io.Reader) (int32, int32, error) {
	id, kind, _, err := readRconPacketFull(reader)
	return id, kind, err
}

func readRconPacketFull(reader io.Reader) (int32, int32, string, error) {
	var size int32
	if err := binary.Read(reader, binary.LittleEndian, &size); err != nil {
		return 0, 0, "", err
	}
	if size < 10 || size > 1024*1024 {
		return 0, 0, "", fmt.Errorf("bad RCON packet size %d", size)
	}
	buf := make([]byte, size)
	if _, err := io.ReadFull(reader, buf); err != nil {
		return 0, 0, "", err
	}
	id := int32(binary.LittleEndian.Uint32(buf[0:4]))
	kind := int32(binary.LittleEndian.Uint32(buf[4:8]))
	body := string(buf[8 : len(buf)-2])
	return id, kind, body, nil
}

// RconWithRetry retries once after a failure: the first attempt often lands
// while the game is still binding its RCON port.
func RconWithRetry(ctx context.Context, target RconTarget, command string, wait func(time.Duration)) (string, error) {
	if wait == nil {
		wait = func(d time.Duration) { time.Sleep(d) }
	}
	reply, err := RconOne(ctx, target, command)
	if err == nil {
		return reply, nil
	}
	wait(time.Second)
	return RconOne(ctx, target, command)
}
