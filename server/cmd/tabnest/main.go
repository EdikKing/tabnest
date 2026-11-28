package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	tabnest "tabnest/server/internal/sync"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	command := "serve"
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	switch command {
	case "healthcheck":
		client := http.Client{Timeout: 3 * time.Second}
		response, err := client.Get("http://127.0.0.1:8080/api/v1/healthz")
		if err != nil {
			return err
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			return errors.New("TabNest is unavailable")
		}
		return nil
	case "serve", "pair", "migrate":
	default:
		return errors.New("usage: tabnest [serve|pair|migrate|healthcheck]")
	}
	dsn := os.Getenv("TABNEST_DATABASE_URL")
	if dsn == "" {
		return errors.New("TABNEST_DATABASE_URL is required")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	setup, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	pool, err := pgxpool.New(setup, dsn)
	if err != nil {
		return errors.New("invalid PostgreSQL connection settings")
	}
	defer pool.Close()
	store := tabnest.Store{Pool: pool}
	if err := store.Migrate(setup); err != nil {
		return fmt.Errorf("migration failed (%T): check database connectivity and permissions", err)
	}
	if command == "migrate" {
		return nil
	}
	if command == "pair" {
		code, err := store.NewPairCode(setup)
		if err == nil {
			fmt.Println(code)
		}
		return err
	}
	cancel()
	interval := 15
	if input := os.Getenv("TABNEST_SNAPSHOT_INTERVAL_MINUTES"); input != "" {
		var err error
		interval, err = strconv.Atoi(input)
		if err != nil || (interval != 5 && interval != 15) {
			return errors.New("TABNEST_SNAPSHOT_INTERVAL_MINUTES must be 5 or 15")
		}
	}
	go store.MaintainHistory(ctx, time.Duration(interval)*time.Minute, func(err error) { log.Printf("snapshot maintenance failed (%T)", err) })
	addr := os.Getenv("TABNEST_LISTEN")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	api := &tabnest.API{Store: store}
	server := &http.Server{
		Addr: addr, Handler: api.Handler(), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 15 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: time.Minute,
		BaseContext: func(_ net.Listener) context.Context { return ctx },
	}
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("TabNest listening on %s", addr)
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	<-stopped
	return nil
}
