package gametemplates

import (
	"strings"
	"testing"
)

func TestLoadTemplates(t *testing.T) {
	templates, err := LoadTemplates()
	if err != nil {
		t.Fatal(err)
	}
	if len(templates) < 4 {
		t.Fatalf("only %d templates loaded", len(templates))
	}
	for i := 1; i < len(templates); i++ {
		if templates[i-1].ID > templates[i].ID {
			t.Fatal("templates are not sorted by id")
		}
	}
}

func TestLoadTemplateRefusesBadID(t *testing.T) {
	if _, err := LoadTemplate("../etc/passwd"); err == nil {
		t.Fatal("a path-shaped id was accepted")
	}
}

func TestGenerateMinecraft(t *testing.T) {
	template, err := LoadTemplate("minecraft-paper")
	if err != nil {
		t.Fatal(err)
	}
	host := HostCapacity{Cores: 8, MemTotal: 32 * 1024 * 1024 * 1024}
	generated, err := GenerateGame(GenerateInput{
		Template: template, Slug: "minecraft",
		Answers:  Answers{"motd": "Hearth", "maxPlayers": 10, "difficulty": "hard"},
		Limits:   Limits{CPUs: 2, MemoryMb: 4096},
		GamePort: 25565, Host: &host,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"container_name: hearth-minecraft",
		`- "25565:25565/tcp"`,
		`- "127.0.0.1:25566:25575/tcp"`,
		"mem_limit: 4096M",
		`EULA: "TRUE"`,
		"MEMORY: 3072M",
		"RCON_PASSWORD: ${RCON_PASSWORD}",
	} {
		if !strings.Contains(generated.Compose, want) {
			t.Fatalf("compose is missing %q:\n%s", want, generated.Compose)
		}
	}
	if generated.Secrets["RCON_PASSWORD"] == "" {
		t.Fatal("no RCON secret was generated")
	}
	if generated.Ports["game"] != 25565 || generated.Ports["rcon"] != 25566 {
		t.Fatalf("ports = %+v", generated.Ports)
	}
}

func TestGenerateIsDeterministicWithKnownSecrets(t *testing.T) {
	template, err := LoadTemplate("minecraft-paper")
	if err != nil {
		t.Fatal(err)
	}
	run := func() string {
		generated, err := GenerateGame(GenerateInput{
			Template: template, Slug: "mc", Limits: Limits{CPUs: 1, MemoryMb: 2048},
			GamePort: 25565, Secrets: map[string]string{"RCON_PASSWORD": "known"},
		})
		if err != nil {
			t.Fatal(err)
		}
		return generated.Compose
	}
	if run() != run() {
		t.Fatal("the generated compose file differs between runs")
	}
}

func TestLimitsAreRefused(t *testing.T) {
	template, err := LoadTemplate("minecraft-paper")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateLimits(template, Limits{CPUs: 1, MemoryMb: 100}, nil); err == nil {
		t.Fatal("a memory limit under the floor was accepted")
	}
	host := HostCapacity{Cores: 2, MemTotal: 8 * 1024 * 1024 * 1024}
	if _, err := ValidateLimits(template, Limits{CPUs: 8, MemoryMb: 4096}, &host); err == nil {
		t.Fatal("a CPU limit over the ceiling was accepted")
	}
	limits, err := ValidateLimits(template, Limits{CPUs: 1.26, MemoryMb: 2048}, nil)
	if err != nil || limits.CPUs != 1.5 {
		t.Fatalf("limits = %+v %v", limits, err)
	}
}
