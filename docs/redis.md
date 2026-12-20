# Local Redis setup

Run `node setup/setup.js --wizard` to install or connect Redis before configuring Supabase. The wizard checks the saved endpoints first. For a fresh local installation, it offers native Redis, Docker, WSL2, and manual configuration. It asks for approval before installing a provider or creating new storage.

- **Native Windows x64** uses an installed compatible Redis executable or downloads the checksum-pinned community Windows Redis 8.4.7 archive to a private user directory.
- **Docker** uses an existing local Docker engine and creates a dedicated container and persistent volume.
- **WSL2** uses an existing distribution. Install or enable WSL2 yourself if needed.
- **Manual** connects to a server you start and manage. Use the queue and cache URLs saved in the backend and market-stream-service `.env` files.

Native installations on Linux and macOS require a compatible Redis binary installed through the OS package manager. Managed providers require Redis 7.4.12 or newer.

After setup, run `node setup/setup.js --start-services`. Coreza checks all four saved queue/cache connections. It reuses a reachable server or starts the managed Redis profile belonging to this checkout. Startup does not download software or take ownership of another checkout’s Redis profile. Run the wizard once if you want Coreza to provision Redis. If another checkout manages the intended instance, start Redis there first and point both services at the matching endpoints. Keep the Redis URLs private.

If the default Redis port is reserved by another checkout, choose a managed method in the wizard and enter an unused port such as 6380. Coreza saves that port for both services and leaves the existing profile and data in place.
