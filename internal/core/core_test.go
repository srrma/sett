package core

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/srrma/hearth/internal/gametemplates"
	"github.com/srrma/hearth/internal/wire"
)

func TestMaskAndMergeEnv(t *testing.T) {
	raw := "# comment\nDB_PASSWORD=hunter2\nPUBLIC_URL=https://home.lan\n"
	masked := MaskEnv(raw)
	if masked != "# comment\nDB_PASSWORD=••••\nPUBLIC_URL=••••\n" {
		t.Fatalf("masked = %q", masked)
	}
	// A masked value sent back keeps the stored line; a changed one replaces it.
	merged := MergeMaskedEnv(&raw, "DB_PASSWORD=••••\nPUBLIC_URL=https://new.lan\n")
	if merged != "DB_PASSWORD=hunter2\nPUBLIC_URL=https://new.lan\n" {
		t.Fatalf("merged = %q", merged)
	}
	if quoted := MergeMaskedEnv(&raw, "DB_PASSWORD=\"••••\"\n"); quoted != "DB_PASSWORD=hunter2\n" {
		t.Fatalf("quoted mask = %q", quoted)
	}
}

func TestParsePublishedPorts(t *testing.T) {
	compose := `
services:
  web:
    image: nginx:1.27
    ports:
      - "8080:80"
      - "127.0.0.1:9090:90/udp"
      - "3000-3002:3000-3002"
      - "53:53/tcp"
  db:
    ports:
      - target: 5432
        published: 15432
        protocol: tcp
`
	ports, err := ParsePublishedPorts(compose)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{
		"tcp:8080": true, "udp:9090": true, "tcp:3000": true, "tcp:3001": true,
		"tcp:3002": true, "tcp:53": true, "tcp:15432": true,
	}
	if len(ports) != len(want) {
		t.Fatalf("ports = %+v", ports)
	}
	for _, port := range ports {
		if !want[port.Proto+":"+itoaInt(int64(port.Port))] {
			t.Fatalf("unexpected port %+v", port)
		}
	}
	if _, err := ParsePublishedPorts("services: [unclosed"); err == nil {
		t.Fatal("broken YAML was accepted")
	}
}

func TestParsePublishedPortsRefusesHostAccess(t *testing.T) {
	// A custom tag is refused; !reset is allowed and stripped.
	if _, err := ParsePublishedPorts("services:\n  x:\n    image: !something nginx\n"); err == nil {
		t.Fatal("a custom tag was accepted")
	}
	if _, err := ParsePublishedPorts("services:\n  x:\n    image: !reset nginx\n"); err != nil {
		t.Fatalf("!reset was refused: %v", err)
	}
}

func TestPlayersFromLog(t *testing.T) {
	players := gametemplates.Players{Method: "log", CountRegex: `There are (\d+) players`}
	count := PlayersFromLog([]string{"noise", "There are 3 players online"}, players)
	if count.Online == nil || *count.Online != 3 || !count.Estimated {
		t.Fatalf("count = %+v", count)
	}
	joins := gametemplates.Players{Method: "log", JoinRegex: `joined`, LeaveRegex: `left`}
	count = PlayersFromLog([]string{"alice joined", "bob joined", "alice left"}, joins)
	if count.Online == nil || *count.Online != 1 {
		t.Fatalf("joins = %+v", count)
	}
	unknown := PlayersFromLog([]string{"nothing"}, gametemplates.Players{Method: "log", CountRegex: `(\d+)`})
	if unknown.Online != nil || unknown.UnknownReason == "" {
		t.Fatalf("unknown = %+v", unknown)
	}
}

func TestScheduledBackupDue(t *testing.T) {
	twentyHours := int64(20 * 60 * 60 * 1000)
	now := int64(100_000_000)
	last := now - twentyHours
	if ScheduledBackupDue(3, 4, &last, now) {
		t.Fatal("a different hour was due")
	}
	if !ScheduledBackupDue(3, 3, &last, now) {
		t.Fatal("the hour was not due")
	}
	if !ScheduledBackupDue(3, 3, nil, now) {
		t.Fatal("a game that never ran was not due")
	}
	recent := now
	if ScheduledBackupDue(3, 3, &recent, now+twentyHours-1) {
		t.Fatal("it ran twice in a day")
	}
	if !ScheduledBackupDue(3, 3, &recent, now+twentyHours) {
		t.Fatal("yesterday's run blocked today's")
	}
}

func TestComputeHostStatus(t *testing.T) {
	recent := int64(100_000)
	host := &Host{Status: "online", LastSeenAt: &recent}
	if got := ComputeHostStatus(host, true, 100_000+10_000); got != wire.HostStatusOnline {
		t.Fatalf("recent = %s", got)
	}
	if got := ComputeHostStatus(host, true, 100_000+40_000); got != wire.HostStatusDegraded {
		t.Fatalf("40s = %s", got)
	}
	if got := ComputeHostStatus(host, true, 100_000+100_000); got != wire.HostStatusOffline {
		t.Fatalf("100s = %s", got)
	}
	if got := ComputeHostStatus(host, false, 100_001); got != wire.HostStatusOffline {
		t.Fatalf("disconnected = %s", got)
	}
	unknown := &Host{Status: "unknown"}
	if got := ComputeHostStatus(unknown, true, 1); got != wire.HostStatusUnknown {
		t.Fatalf("unknown = %s", got)
	}
}

func TestParseImageReference(t *testing.T) {
	cases := []struct {
		in         string
		registry   string
		repository string
		tag        string
		digest     string
	}{
		{"nginx", "docker.io", "library/nginx", "latest", ""},
		{"ghcr.io/a/b:1", "ghcr.io", "a/b", "1", ""},
		{"registry.local:5000/x@sha256:abc", "registry.local:5000", "x", "latest", "sha256:abc"},
		{"localhost/y", "localhost", "y", "latest", ""},
		{"itzg/minecraft-server:java25", "docker.io", "itzg/minecraft-server", "java25", ""},
	}
	for _, c := range cases {
		got := ParseImageReference(c.in)
		if got.Registry != c.registry || got.Repository != c.repository || got.Tag != c.tag || got.Digest != c.digest {
			t.Fatalf("%q = %+v", c.in, got)
		}
	}
}

func TestNormalizeDigest(t *testing.T) {
	digest := "sha256:" + repeat("a", 64)
	if got := NormalizeDigest(&digest); got == nil || *got != digest {
		t.Fatalf("bare digest = %v", got)
	}
	pinned := "repo@" + digest
	if got := NormalizeDigest(&pinned); got == nil || *got != digest {
		t.Fatalf("pinned digest = %v", got)
	}
	bad := "not-a-digest"
	if NormalizeDigest(&bad) != nil {
		t.Fatal("a bad digest was accepted")
	}
	if NormalizeDigest(nil) != nil {
		t.Fatal("nil was accepted")
	}
}

func repeat(value string, count int) string {
	out := ""
	for i := 0; i < count; i++ {
		out += value
	}
	return out
}

func TestEventBusSequenceAndTopics(t *testing.T) {
	bus := NewEventBus(func() int64 { return 5 })
	all, unsubscribeAll := bus.Subscribe(nil)
	defer unsubscribeAll()
	metrics, unsubscribeMetrics := bus.Subscribe([]string{"hostmetrics"})
	defer unsubscribeMetrics()

	hello := bus.Hello()
	if hello.Seq != 1 || hello.ServerTime == nil || *hello.ServerTime != 5 {
		t.Fatalf("hello = %+v", hello)
	}
	first := bus.Publish(wire.HostStatusEvent(0, "local", wire.HostStatusOnline, 1))
	if first.Seq != 2 {
		t.Fatalf("seq = %d", first.Seq)
	}
	bus.Publish(wire.HostMetricsEvent(0, "local", wire.MetricSample{TS: 1}))
	third := bus.Publish(wire.HostStatusEvent(0, "local", wire.HostStatusOffline, 2))
	if third.Seq != 4 {
		t.Fatalf("seq = %d", third.Seq)
	}

	if len(all) != 2 { // host.metrics is opt-in for the default stream
		t.Fatalf("default subscriber got %d events", len(all))
	}
	select {
	case got := <-metrics:
		if got.Type != "host.metrics" {
			t.Fatalf("metrics subscriber got %+v", got)
		}
	case <-time.After(time.Second):
		t.Fatal("the metrics subscriber got nothing")
	}
}

func TestJobsAreBounded(t *testing.T) {
	bus := NewEventBus(nil)
	jobs := NewJobService(bus)
	var last wire.Job
	for i := 0; i < keepJobs+5; i++ {
		last = jobs.Create("test")
	}
	if jobs.Find(last.ID) == nil {
		t.Fatal("the newest job is missing")
	}
	for i := 0; i < maxJobLogLines+5; i++ {
		jobs.Line(last.ID, "line")
	}
	job := jobs.Find(last.ID)
	if len(job.Log) != maxJobLogLines {
		t.Fatalf("log kept %d lines", len(job.Log))
	}
	progress := 2.0
	state := wire.JobStateDone
	updated := jobs.Update(last.ID, JobPatch{Progress: &progress, State: &state})
	if updated == nil || updated.Progress != 1 || updated.State != wire.JobStateDone {
		t.Fatalf("updated = %+v", updated)
	}
}

func TestAppConflictCodes(t *testing.T) {
	row := &appRow{Name: "web", State: string(wire.AppStateRunning)}
	if err := assertAllowed(row, AppStart, false, false); err == nil {
		t.Fatal("starting a running app was allowed")
	} else if conflict, ok := err.(*AppConflict); !ok || conflict.Code != "APP_ALREADY_RUNNING" {
		t.Fatalf("err = %v", err)
	}
	paused := &appRow{Name: "web", State: string(wire.AppStatePaused)}
	if err := assertAllowed(paused, AppStart, false, false); err == nil {
		t.Fatal("starting a paused app was allowed")
	}
	if err := assertAllowed(row, AppRemove, false, true); err == nil {
		t.Fatal("removing a stack-managed app without force was allowed")
	}
	if err := assertAllowed(row, AppRemove, true, true); err != nil {
		t.Fatalf("forced removal refused: %v", err)
	}
}

func TestParseJSONFallback(t *testing.T) {
	text := `{"a":1}`
	if got := parseJSON[map[string]int](&text, nil); got["a"] != 1 {
		t.Fatalf("parsed = %v", got)
	}
	broken := "{"
	if got := parseJSON[map[string]int](&broken, map[string]int{"fallback": 2}); got["fallback"] != 2 {
		t.Fatal("a broken value did not fall back")
	}
}

func TestAuditWritesOneRow(t *testing.T) {
	db := testDB(t)
	if err := WriteAudit(db, AuditEntry{Action: "app.start", Detail: map[string]any{"appId": "a"}}); err != nil {
		t.Fatal(err)
	}
	var action, detail string
	if err := db.QueryRow(`SELECT action, detail FROM audit_log`).Scan(&action, &detail); err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(detail), &parsed); err != nil || parsed["appId"] != "a" {
		t.Fatalf("detail = %q", detail)
	}
}
