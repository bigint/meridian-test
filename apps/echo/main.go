// Says which node and container answered. It runs on two or more nodes
// with no volume and no health path, so Meridian waits for its port, and
// its start command passes -start-command, which it reports back. No
// Dockerfile: Meridian builds it with Railpack.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"syscall"
	"time"
)

func main() {
	startCommand := flag.Bool("start-command", false, "set by the service's start command")
	flag.Parse()

	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	container, _ := os.Hostname()
	startedAt := time.Now().UTC()

	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{
			"service":       os.Getenv("MERIDIAN_SERVICE_NAME"),
			"node":          os.Getenv("MERIDIAN_NODE_NAME"),
			"commit":        os.Getenv("MERIDIAN_GIT_COMMIT_SHA"),
			"container":     container,
			"started_at":    startedAt,
			"start_command": *startCommand,
			"go":            runtime.Version(),
		})
	})

	server := &http.Server{Addr: ":" + port, ReadHeaderTimeout: 10 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		server.Shutdown(shutdown)
	}()

	log.Printf("echo listening on :%s on %s, start command: %v", port, os.Getenv("MERIDIAN_NODE_NAME"), *startCommand)
	if err := server.ListenAndServe(); err != http.ErrServerClosed {
		log.Fatal(err)
	}
}
