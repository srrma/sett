// Package cli is the `hearth` command: serve by default, plus the small
// escape hatches an owner needs from the machine.
package cli

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	_ "modernc.org/sqlite"

	"github.com/srrma/hearth/internal/config"
	"github.com/srrma/hearth/internal/hub"
	"github.com/srrma/hearth/internal/wire"
)

type Command struct {
	Kind    string // serve, version, db-backup, db-restore, user-unlock, config-set, help, error
	Detail  bool
	Source  string
	Email   string
	Key     string
	Value   string
	Message string
}

func ParseArgs(argv []string) Command {
	first := ""
	if len(argv) > 0 {
		first = argv[0]
	}
	second, third := "", ""
	if len(argv) > 1 {
		second = argv[1]
	}
	if len(argv) > 2 {
		third = argv[2]
	}
	switch {
	case first == "--help" || first == "-h" || first == "help":
		return Command{Kind: "help"}
	case first == "--version" || first == "-v":
		return Command{Kind: "version"}
	case first == "version":
		return Command{Kind: "version", Detail: true}
	case first == "":
		// No arguments is what the service unit runs: start the dashboard.
		return Command{Kind: "serve"}
	case first == "db" && second == "backup":
		return Command{Kind: "db-backup"}
	case first == "db" && second == "restore" && third != "":
		return Command{Kind: "db-restore", Source: third}
	case first == "db" && second == "restore":
		return Command{Kind: "error", Message: "Say which backup to restore, for example: hearth db restore /var/lib/hearth/backups/hearth-2026-01-01.db"}
	case first == "db":
		return Command{Kind: "error", Message: "The database command has two forms: \"hearth db backup\" and \"hearth db restore <file>\"."}
	case first == "user" && second == "unlock" && third != "":
		return Command{Kind: "user-unlock", Email: third}
	case first == "user" && second == "unlock":
		return Command{Kind: "error", Message: "Say which account to unlock, for example: hearth user unlock you@home.lan"}
	case first == "user":
		return Command{Kind: "error", Message: "The user command has one form: \"hearth user unlock <email>\"."}
	case first == "config" && second == "set" && third != "" && len(argv) > 3:
		return Command{Kind: "config-set", Key: third, Value: argv[3]}
	case first == "config":
		return Command{Kind: "error", Message: "The config command has one form: \"hearth config set <key> <value>\", for example \"hearth config set listen :9000\"."}
	default:
		return Command{Kind: "error", Message: fmt.Sprintf("Hearth does not know the command %q. Run \"hearth --help\" to see the commands.", first)}
	}
}

const helpText = `Hearth

Usage:
  hearth                             start Hearth (this is what the service runs)
  hearth version                     show the core, web and agent protocol versions
  hearth db backup                   copy the database to /var/lib/hearth/backups
  hearth db restore <file>           replace the database with a backup
  hearth user unlock <email>         unlock a locked account
  hearth config set <key> <value>    change one setting in the service's env file

Options:
  -h, --help      show this message
  -v, --version   show the version`

func Describe(command Command) string {
	switch command.Kind {
	case "version":
		if command.Detail {
			return fmt.Sprintf("core           %s\nweb            %s\nagent protocol %d",
				wire.Version, wire.Version, wire.AgentProtocol)
		}
		return wire.Version
	case "help":
		return helpText
	case "error":
		return command.Message
	case "serve":
		return "Start Hearth."
	case "db-backup":
		return "Back up the Hearth database."
	case "db-restore":
		return "Restore the Hearth database from " + command.Source + "."
	case "user-unlock":
		return "Unlock the account " + command.Email + "."
	case "config-set":
		return "Set " + command.Key + " to " + command.Value + "."
	}
	return ""
}

func Run(argv []string) int {
	command := ParseArgs(argv)
	switch command.Kind {
	case "help", "version":
		fmt.Println(Describe(command))
		return 0
	case "error":
		fmt.Fprintln(os.Stderr, command.Message)
		return 2
	case "serve":
		return serve()
	case "db-backup":
		return backupDatabase()
	case "db-restore":
		return restoreDatabase(command.Source)
	case "user-unlock":
		return unlockAccount(command.Email)
	case "config-set":
		return setConfig(command.Key, command.Value)
	}
	return 0
}

func serve() int {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintln(os.Stderr, startupFailure(err))
		return 1
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	started, err := hub.Start(ctx, hub.Options{Config: cfg})
	if err != nil {
		fmt.Fprintln(os.Stderr, startupFailure(err))
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	fmt.Printf("Hearth is running at %s. Open it in a browser.\n", started.URL)

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	sig := <-signals
	fmt.Printf("\nStopping Hearth (%s)...\n", sig)
	// Ten seconds, then exit whatever is still open: a stream nobody reads must
	// not keep the process alive until the service manager kills it.
	done := make(chan struct{})
	go func() {
		_ = started.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		fmt.Fprintln(os.Stderr, "Hearth did not finish stopping in time and is exiting anyway.")
	}
	return 0
}

// startupFailure says a failure in words a non-technical person can act on.
func startupFailure(err error) string {
	text := err.Error()
	switch {
	case strings.Contains(text, "address already in use"):
		return "That port is already in use. Stop the other program, or set HEARTH_LISTEN to a different port."
	case strings.Contains(text, "permission denied"):
		return "Hearth is not allowed to use that port. Pick a port above 1024, or give Hearth the right to bind it."
	case strings.Contains(text, "cannot assign requested address"):
		return "That address does not belong to this machine. Check HEARTH_LISTEN."
	case strings.Contains(text, "no space left"):
		return "The disk is full, so Hearth could not save its data. Free some space and start it again."
	}
	return "Hearth could not start. The reason is in the log just below this line."
}

// DataDir: Hearth may only write inside its own data directory, so every path
// below is built from this root and never from an argument.
func DataDir() string {
	dataDir := strings.TrimSpace(os.Getenv("HEARTH_DATA_DIR"))
	if dataDir == "" {
		dataDir = "/var/lib/hearth"
	}
	return dataDir
}

func DatabasePath() string { return filepath.Join(DataDir(), "hearth.db") }

// EnvFilePath is the file the service unit reads beside the database.
func EnvFilePath() string {
	path := strings.TrimSpace(os.Getenv("HEARTH_ENV_FILE"))
	if path == "" {
		path = "/etc/hearth/hearth.env"
	}
	return path
}

var configKeys = map[string]string{
	"listen":           "HEARTH_LISTEN",
	"bind_lan":         "HEARTH_BIND_LAN",
	"data_dir":         "HEARTH_DATA_DIR",
	"stacks_dir":       "HEARTH_STACKS_DIR",
	"docker_socket":    "HEARTH_DOCKER_SOCKET",
	"trust_proxy":      "HEARTH_TRUST_PROXY",
	"update_check":     "HEARTH_UPDATE_CHECK",
	"retention_raw":    "HEARTH_RETENTION_RAW",
	"retention_rollup": "HEARTH_RETENTION_ROLLUP",
}

// SetConfig is the documented escape hatch for settings the UI does not
// expose: one KEY=value line in the service's env file. Comments and other
// lines stay.
func setConfig(key, value string) int {
	name := configKeys[strings.ToLower(strings.TrimSpace(key))]
	if name == "" {
		known := make([]string, 0, len(configKeys))
		for k := range configKeys {
			known = append(known, k)
		}
		sortStrings(known)
		fmt.Fprintf(os.Stderr, "Hearth does not know the setting %q. It knows: %s.\n", key, strings.Join(known, ", "))
		return 1
	}
	if strings.ContainsAny(value, "\r\n") {
		fmt.Fprintln(os.Stderr, "A setting is one line. Remove the line break and try again.")
		return 1
	}
	path := EnvFilePath()
	var lines []string
	if data, err := os.ReadFile(path); err == nil {
		lines = strings.Split(string(data), "\n")
		if len(lines) > 0 && lines[len(lines)-1] == "" {
			lines = lines[:len(lines)-1]
		}
	}
	prefix := name + "="
	replaced := false
	for i, line := range lines {
		if strings.HasPrefix(line, prefix) {
			lines[i] = prefix + value
			replaced = true
			break
		}
	}
	if !replaced {
		lines = append(lines, prefix+value)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	fmt.Printf("Set %s=%s in %s. Restart Hearth to use it.\n", name, value, path)
	return 0
}

func backupDatabase() int {
	database := DatabasePath()
	if _, err := os.Stat(database); err != nil {
		fmt.Println("There is no Hearth database to back up yet.")
		return 0
	}
	backups := filepath.Join(DataDir(), "backups")
	if err := os.MkdirAll(backups, 0o750); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	destination := filepath.Join(backups, fmt.Sprintf("hearth-%d.db", timeNowMillis()))
	conn, err := sql.Open("sqlite", "file:"+database+"?mode=ro")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer conn.Close()
	// VACUUM INTO is safe while Hearth runs, and the path is a bound value.
	if _, err := conn.Exec(`VACUUM INTO ?`, destination); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	fmt.Printf("Backed up to %s.\n", destination)
	return 0
}

func restoreDatabase(source string) int {
	if _, err := os.Stat(source); err != nil {
		fmt.Fprintf(os.Stderr, "There is no backup at %s. Check the path and try again.\n", source)
		return 1
	}
	database := DatabasePath()
	if _, err := os.Stat(database); err == nil && databaseInUse(database) {
		// Copying over a database another process is writing corrupts both.
		fmt.Fprintln(os.Stderr, "Hearth is still running. Stop it first, then run this again.")
		return 1
	}
	if err := os.MkdirAll(DataDir(), 0o750); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if err := copyFile(source, database); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	// The write-ahead log and shared-memory files beside the database belong to
	// the database that was there. Left in place, SQLite would replay them over
	// the restored file on the next start.
	for _, sidecar := range []string{"-wal", "-shm", "-journal"} {
		_ = os.Remove(database + sidecar)
	}
	fmt.Printf("Restored the database from %s. Start Hearth again to use it.\n", source)
	return 0
}

func copyFile(source, destination string) error {
	data, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	return os.WriteFile(destination, data, 0o600)
}

// databaseInUse is true only when another connection holds the database. A
// damaged file is not "in use": restoring over it is exactly what the user
// needs to do.
func databaseInUse(path string) bool {
	probe, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(500)")
	if err != nil {
		return false
	}
	defer probe.Close()
	probe.SetMaxOpenConns(1)
	if _, err := probe.Exec(`PRAGMA locking_mode = EXCLUSIVE`); err != nil {
		return strings.Contains(err.Error(), "SQLITE_BUSY") || strings.Contains(err.Error(), "database is locked")
	}
	// A fresh connection takes no lock until it writes, so an idle running
	// Hearth would look stopped. Exclusive locking mode makes the probe
	// contend with it immediately.
	if _, err := probe.Exec(`BEGIN EXCLUSIVE`); err != nil {
		return strings.Contains(err.Error(), "SQLITE_BUSY") || strings.Contains(err.Error(), "database is locked")
	}
	_, _ = probe.Exec(`ROLLBACK`)
	return false
}

// unlockAccount is the lockout escape hatch: an administrator who cannot sign
// in can re-enable their own account from the machine.
func unlockAccount(email string) int {
	database := DatabasePath()
	if _, err := os.Stat(database); err != nil {
		fmt.Println("There are no accounts on this machine yet.")
		return 0
	}
	conn, err := sql.Open("sqlite", "file:"+database+"?_pragma=busy_timeout(5000)")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer conn.Close()
	result, err := conn.Exec(`UPDATE users SET disabled = 0 WHERE email = ?`, strings.ToLower(strings.TrimSpace(email)))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	changed, _ := result.RowsAffected()
	if changed == 0 {
		fmt.Printf("No account is disabled for %s. Nothing changed.\n", email)
		return 0
	}
	fmt.Printf("Unlocked %s. They can sign in again.\n", email)
	return 0
}

func timeNowMillis() int64 { return time.Now().UnixMilli() }

func sortStrings(values []string) { sort.Strings(values) }
