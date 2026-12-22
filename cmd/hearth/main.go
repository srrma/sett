// Command hearth is the Hearth server: one web page for a homelab.
package main

import (
	"os"

	"github.com/srrma/hearth/internal/cli"
)

func main() {
	os.Exit(cli.Run(os.Args[1:]))
}
