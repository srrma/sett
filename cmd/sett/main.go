// Command sett is the Sett server: one web page for a homelab.
package main

import (
	"os"

	"github.com/srrma/sett/internal/cli"
)

func main() {
	os.Exit(cli.Run(os.Args[1:]))
}
