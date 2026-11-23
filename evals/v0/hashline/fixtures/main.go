package main

import (
	"fmt"
	"os"
)

func greeting(name string) string {
	return "hello " + name
}

func run(args []string) int {
	if len(args) < 1 {
		fmt.Println("usage: greet <name>")
		return 2
	}
	fmt.Println(greeting(args[0]))
	return 0
}

func main() {
	os.Exit(run(os.Args[1:]))
}
