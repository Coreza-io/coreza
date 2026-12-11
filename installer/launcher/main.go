// Coreza Setup & Launcher
//
// Thin Windows launcher that:
//   1. Checks local installation state, or runs setup explicitly.
//   2. Spawns the three dev servers in their own console windows.
//   3. Waits for the frontend to be reachable, then opens the default browser.
//
// Build (from any OS):
//   GOOS=windows GOARCH=amd64 go build -ldflags="-s -w" -o setup.exe ./installer/launcher
//
// Place the resulting setup.exe at the repo root next to package.json.
package main

import (
	"bufio"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const defaultFrontendPort = 8080

func main() {
	setupOnly := flag.Bool("setup-only", false, "Run setup only; do not launch services")
	startOnly := flag.Bool("start-only", false, "Validate and launch services (same as default)")
	replaceToken := flag.Bool("replace-supabase-token", false, "Replace the saved token during setup")
	replacePassword := flag.Bool("replace-supabase-password", false, "Replace the saved password during setup")
	noBrowser := flag.Bool("no-browser", false, "Do not open the browser after launch")
	flag.Parse()

	root, err := repoRoot()
	if err != nil {
		fail("Could not resolve repository root: %v", err)
	}
	if err := os.Chdir(root); err != nil {
		fail("Could not change directory to %s: %v", root, err)
	}

	banner()
	fmt.Printf("Repository: %s\n\n", root)

	if (*setupOnly && *startOnly) || (!*setupOnly && (*replaceToken || *replacePassword)) {
		fail("Use credential replacement with --setup-only.")
	}
	if err := ensureNode(); err != nil {
		fail("%v\n\nInstall Node.js 18+ from https://nodejs.org and re-run setup.exe.", err)
	}
	if *setupOnly {
		var args []string
		if *replaceToken {
			args = append(args, "--replace-supabase-token")
		}
		if *replacePassword {
			args = append(args, "--replace-supabase-password")
		}
		if err := runSetup(root, args...); err != nil {
			fail("Setup failed: %v", err)
		}
		fmt.Println("\nSetup-only mode complete.")
		pause()
		return
	}
	ports, err := launchWithGuard(root)
	if err != nil {
		fail("Startup failed: %v", err)
	}

	port := detectFrontendPort(root)

	url := fmt.Sprintf("http://localhost:%d", port)
	fmt.Printf("\nWaiting for frontend at %s ...\n", url)
	if waitForHTTP(url, 60*time.Second) {
		fmt.Println("Frontend is up.")
		if !*noBrowser {
			openBrowser(url)
		}
	} else {
		fmt.Println("Frontend did not respond within 60s. Check the Frontend console window.")
	}

	fmt.Println("\n=== Coreza is running ===")
	fmt.Printf("  Frontend:      %s\n", url)
	fmt.Printf("  Backend:       http://localhost:%d\n", ports[0])
	fmt.Printf("  Market stream: ws://localhost:%d\n", ports[1])
	fmt.Println("\nClose any of the three console windows to stop that service.")
	fmt.Println("Re-run setup.exe to start everything again.")
	pause()
}

// ---------------------------------------------------------------- helpers

func repoRoot() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.Dir(exe), nil
}

func banner() {
	fmt.Println("============================================")
	fmt.Println(" Coreza Trading Platform - Setup & Launcher ")
	fmt.Println("============================================")
}

func ensureNode() error {
	if _, err := exec.LookPath("node"); err != nil {
		return fmt.Errorf("Node.js was not found on PATH")
	}
	return nil
}

func runSetup(root string, args ...string) error {
	fmt.Println("=== Running setup/setup.js ===")
	cmd := exec.Command("node", append([]string{filepath.Join("setup", "setup.js")}, args...)...)
	cmd.Dir = root
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func launchWithGuard(root string) (ports [2]int, result error) {
	guard := exec.Command("node", filepath.Join("setup", "setup.js"), "--launcher-guard")
	guard.Dir = root
	guard.Env = runtimeEnvironment()
	guard.Stderr = os.Stderr
	stdin, err := guard.StdinPipe()
	if err != nil {
		return ports, err
	}
	defer stdin.Close()
	stdout, err := guard.StdoutPipe()
	if err != nil {
		return ports, err
	}
	if err := guard.Start(); err != nil {
		return ports, err
	}
	defer func() {
		_ = stdin.Close()
		if err := guard.Wait(); err != nil && result == nil {
			result = err
		}
	}()

	reader := bufio.NewScanner(stdout)
	for reader.Scan() {
		line := reader.Text()
		if _, err := fmt.Sscanf(line, "COREZA_STARTUP_READY %d %d", &ports[0], &ports[1]); err == nil {
			break
		}
		fmt.Println(line)
	}
	if ports[0] == 0 || ports[1] == 0 {
		return ports, fmt.Errorf("local validation failed. See setup.exe --setup-only and docs/SETUP.md")
	}

	started := false
	defer func() {
		if result != nil && started {
			fmt.Fprintf(os.Stderr, "%v. Close the Coreza service windows before releasing the startup lock.\n", result)
			pause()
		}
	}()
	fmt.Println("\n=== Launching dev servers ===")
	services := []struct{ title, dir string }{
		{"Coreza Frontend", root},
		{"Coreza Backend", filepath.Join(root, "coreza-backend")},
		{"Coreza Market Stream", filepath.Join(root, "coreza-backend", "market-stream-service")},
	}
	for _, service := range services {
		if err := launchService(service.title, service.dir, "npm run dev"); err != nil {
			return ports, fmt.Errorf("could not launch %s: %w", service.title, err)
		}
		started = true
	}
	deadline := time.Now().Add(60 * time.Second)
	for _, port := range ports {
		if !waitForLocalPort(port, deadline) {
			return ports, fmt.Errorf("port %d did not become ready", port)
		}
	}
	return ports, nil
}

func waitForLocalPort(port int, deadline time.Time) bool {
	for time.Now().Before(deadline) {
		for _, host := range []string{"127.0.0.1", "::1"} {
			conn, err := net.DialTimeout("tcp", net.JoinHostPort(host, strconv.Itoa(port)), time.Second)
			if err == nil {
				_ = conn.Close()
				return true
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	return false
}

func runtimeEnvironment() []string {
	var env []string
	for _, value := range os.Environ() {
		name, _, _ := strings.Cut(value, "=")
		switch strings.ToUpper(name) {
		case "SUPABASE_ACCESS_TOKEN", "SUPABASE_DB_PASSWORD", "VITE_SUPABASE_ACCESS_TOKEN", "VITE_SUPABASE_DB_PASSWORD":
			continue
		}
		env = append(env, value)
	}
	return env
}

// launchService opens a new cmd.exe window running the given npm command in cwd.
// `cmd /k` keeps the window open after the process exits so users can read errors.
func launchService(title, cwd, command string) error {
	if runtime.GOOS != "windows" {
		// Fallback for non-Windows dev/testing of the launcher.
		fmt.Printf("[launch] %s :: cd %s && %s\n", title, cwd, command)
		c := exec.Command("sh", "-c", command)
		c.Dir = cwd
		c.Env = runtimeEnvironment()
		return c.Start()
	}
	// `start "title" /D "<cwd>" cmd /k "<command>"`
	args := []string{"/c", "start", title, "/D", cwd, "cmd", "/k", command}
	c := exec.Command("cmd", args...)
	c.Env = runtimeEnvironment()
	if err := c.Start(); err != nil {
		return err
	}
	fmt.Printf("  -> %s\n", title)
	return nil
}

// detectFrontendPort parses vite.config.ts for `port: <n>`; falls back to 8080.
func detectFrontendPort(root string) int {
	data, err := os.ReadFile(filepath.Join(root, "vite.config.ts"))
	if err != nil {
		return defaultFrontendPort
	}
	re := regexp.MustCompile(`port\s*:\s*(\d+)`)
	if m := re.FindStringSubmatch(string(data)); len(m) == 2 {
		if p, err := strconv.Atoi(m[1]); err == nil && p > 0 {
			return p
		}
	}
	return defaultFrontendPort
}

func waitForHTTP(url string, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 2 * time.Second}
	host := url[len("http://"):]
	for time.Now().Before(deadline) {
		// Try a TCP connect first (cheaper than HTTP) then a real GET.
		conn, err := net.DialTimeout("tcp", host, 1*time.Second)
		if err == nil {
			_ = conn.Close()
			resp, err := client.Get(url)
			if err == nil {
				resp.Body.Close()
				return true
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	return false
}

func openBrowser(url string) {
	fmt.Printf("Opening %s in your default browser...\n", url)
	var c *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		c = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		c = exec.Command("open", url)
	default:
		c = exec.Command("xdg-open", url)
	}
	c.Env = runtimeEnvironment()
	_ = c.Start()
}

func pause() {
	fmt.Print("\nPress Enter to close this window...")
	bufio.NewReader(os.Stdin).ReadString('\n')
}

func fail(format string, args ...interface{}) {
	fmt.Fprintf(os.Stderr, "\n[ERROR] "+format+"\n", args...)
	pause()
	os.Exit(1)
}
