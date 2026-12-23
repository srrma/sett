/**
 * The stack catalogue: one entry per app a homelab actually runs, in the same
 * shape the New stack page already used. This is not a second gallery: it is
 * the existing "From a template" list, extended.
 *
 * Tags are pinned on purpose, because Sett checks them for updates. A
 * template that needs a fresh secret (a database password) generates one so
 * two installs never share it.
 */

export type CatalogueCategory =
  | 'Media'
  | 'Downloads'
  | 'Files'
  | 'Home'
  | 'Security'
  | 'Development'
  | 'Monitoring'
  | 'Network'
  | 'Notifications'
  | 'AI'
  | 'Management';

/** The icon names the page knows; the catalogue only names them. */
export const ICON_NAMES = [
  'movie',
  'music',
  'tv',
  'download',
  'cloud',
  'sync',
  'home',
  'lock',
  'git',
  'heartbeat',
  'terminal',
  'network',
  'bell',
  'robot',
  'box',
  'database',
  'globe',
  'book',
  'rss',
  'chart',
  'shield',
  'dashboard',
  'proxy',
  'server',
] as const;

export type IconName = (typeof ICON_NAMES)[number];

export type StackTemplate = {
  id: string;
  label: string;
  category: CatalogueCategory;
  /** One line, shown on the card. */
  description: string;
  /** A short paragraph for someone who has never heard of the app. */
  about: string;
  icon: IconName;
  homepage: string;
  tags: string[];
  /** Another tool Sett already covers; the user may still prefer it. */
  overlap?: string;
  /** Something the machine must provide (a free port, a domain, a GPU). */
  requires?: string;
  name: string;
  compose: string;
  /** Values the compose file refers to as variables, made fresh each time the template is chosen. */
  env?: () => string;
};

const linuxserver = (
  image: string,
  ports: string[],
  volumes: string[],
  env: string[] = [],
): string => `
services:
  app:
    image: ${image}
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Etc/UTC${env.map((line) => `\n      - ${line}`).join('')}
    ports:
${ports.map((port) => `      - "${port}"`).join('\n')}
    volumes:
${volumes.map((volume) => `      - ${volume}`).join('\n')}
    restart: unless-stopped
`;

export const STACK_TEMPLATES: StackTemplate[] = [
  {
    id: 'jellyfin',
    label: 'Jellyfin',
    category: 'Media',
    icon: 'movie',
    homepage: 'https://jellyfin.org',
    tags: ['media', 'films', 'music', 'streaming'],
    description: 'Your films, shows and music, streamed to any device.',
    about:
      'A free media server. Point it at a folder of videos and it fetches the posters, subtitles and episode names, then plays them in a browser, on a TV or in a phone app. No account anywhere is needed.',
    name: 'jellyfin',
    compose: `services:
  jellyfin:
    image: jellyfin/jellyfin:10.11.11
    ports:
      - "8096:8096"
    volumes:
      - ./config:/config
      - ./cache:/cache
      - ./media:/media
    restart: unless-stopped
`,
  },
  {
    id: 'navidrome',
    label: 'Navidrome',
    category: 'Media',
    icon: 'music',
    homepage: 'https://www.navidrome.org',
    tags: ['music', 'streaming', 'subsonic'],
    description: 'Streams your music library to any Subsonic-compatible app.',
    about:
      'A music server that reads your files, keeps the tags, and speaks the Subsonic API, so dozens of existing phone and desktop players work with it. Put your music in ./music.',
    name: 'navidrome',
    compose: `services:
  navidrome:
    image: deluan/navidrome:0.65.0
    ports:
      - "4533:4533"
    volumes:
      - ./data:/data
      - ./music:/music:ro
    restart: unless-stopped
`,
  },
  {
    id: 'audiobookshelf',
    label: 'Audiobookshelf',
    category: 'Media',
    icon: 'book',
    homepage: 'https://www.audiobookshelf.org',
    tags: ['audiobooks', 'podcasts', 'ebooks'],
    description: 'Audiobooks and podcasts, with progress kept across devices.',
    about:
      'A self-hosted audiobook and podcast server. It remembers where you stopped in each book, works with its own phone apps, and can also read ebooks. Your library goes in ./audiobooks.',
    name: 'audiobookshelf',
    compose: `services:
  audiobookshelf:
    image: ghcr.io/advplyr/audiobookshelf:3.0.0
    ports:
      - "13378:80"
    volumes:
      - ./audiobooks:/audiobooks
      - ./podcasts:/podcasts
      - ./config:/config
      - ./metadata:/metadata
    restart: unless-stopped
`,
  },
  {
    id: 'sonarr',
    label: 'Sonarr',
    category: 'Downloads',
    icon: 'tv',
    homepage: 'https://sonarr.tv',
    tags: ['tv', 'automation', 'downloads'],
    description: 'Watches for new episodes and sends them to your downloader.',
    about:
      'A TV-show manager. It follows the shows you add, searches indexers for new episodes, hands them to a downloader such as qBittorrent, and renames and files the result.',
    name: 'sonarr',
    compose: linuxserver(
      'lscr.io/linuxserver/sonarr:4.0.20',
      ['8989:8989'],
      ['./config:/config', './tv:/tv', './downloads:/downloads'],
    ),
  },
  {
    id: 'radarr',
    label: 'Radarr',
    category: 'Downloads',
    icon: 'movie',
    homepage: 'https://radarr.video',
    tags: ['films', 'automation', 'downloads'],
    description: 'The same idea as Sonarr, for films.',
    about:
      'A film manager. Add a film, and it searches, downloads, renames and files it. It pairs with Sonarr and Prowlarr, and with any downloader.',
    name: 'radarr',
    compose: linuxserver(
      'lscr.io/linuxserver/radarr:7.0.3',
      ['7878:7878'],
      ['./config:/config', './movies:/movies', './downloads:/downloads'],
    ),
  },
  {
    id: 'prowlarr',
    label: 'Prowlarr',
    category: 'Downloads',
    icon: 'download',
    homepage: 'https://prowlarr.com',
    tags: ['indexers', 'downloads'],
    description: 'One list of indexers, shared with Sonarr and Radarr.',
    about:
      'Keeps your tracker and Usenet indexer logins in one place and pushes them into Sonarr, Radarr and the downloaders, instead of typing the same settings into each.',
    name: 'prowlarr',
    compose: linuxserver('lscr.io/linuxserver/prowlarr:3.1.0', ['9696:9696'], ['./config:/config']),
  },
  {
    id: 'qbittorrent',
    label: 'qBittorrent',
    category: 'Downloads',
    icon: 'download',
    homepage: 'https://www.qbittorrent.org',
    tags: ['torrent', 'downloads'],
    description: 'A BitTorrent client with a web page on port 8081.',
    about:
      'The familiar open-source torrent client, with its own web interface. Sett keeps port 8080, so this one is published on 8081.',
    name: 'qbittorrent',
    compose: linuxserver(
      'lscr.io/linuxserver/qbittorrent:5.3.1',
      ['8081:8080', '6881:6881', '6881:6881/udp'],
      ['./config:/config', './downloads:/downloads'],
      ['WEBUI_PORT=8080'],
    ),
  },
  {
    id: 'sabnzbd',
    label: 'SABnzbd',
    category: 'Downloads',
    icon: 'download',
    homepage: 'https://sabnzbd.org',
    tags: ['usenet', 'downloads'],
    description: 'A Usenet downloader, if you use one.',
    about:
      'Downloads from Usenet servers, checks and repairs the files, and unpacks them. Its web page is on port 8085 so Sett keeps 8080.',
    name: 'sabnzbd',
    compose: linuxserver(
      'lscr.io/linuxserver/sabnzbd:5.2.0',
      ['8085:8080', '9090:9090'],
      ['./config:/config', './downloads:/downloads'],
      ['WEBUI_PORT=8080'],
    ),
  },
  {
    id: 'nextcloud',
    label: 'Nextcloud',
    category: 'Files',
    icon: 'cloud',
    homepage: 'https://nextcloud.com',
    tags: ['files', 'sync', 'calendar', 'contacts'],
    description: 'Your own file sync, calendar and contacts.',
    about:
      'A private cloud: files, calendars, contacts and phone sync, with apps for every platform. It starts with a built-in database; add a PostgreSQL service before you trust it with much.',
    requires: 'Uses the built-in database until you add one. Port 8082.',
    name: 'nextcloud',
    compose: `services:
  nextcloud:
    image: nextcloud:35.0.4-apache
    ports:
      - "8082:80"
    volumes:
      - ./data:/var/www/html
    restart: unless-stopped
`,
  },
  {
    id: 'syncthing',
    label: 'Syncthing',
    category: 'Files',
    icon: 'sync',
    homepage: 'https://syncthing.net',
    tags: ['sync', 'files', 'peer-to-peer'],
    description: 'Keeps folders the same on every device, without a cloud.',
    about:
      'Copies changes between your devices directly, with no server in the middle. Its web page is on 8384; the sync ports are 22000 and 21027.',
    name: 'syncthing',
    compose: `services:
  syncthing:
    image: syncthing/syncthing:2.2.0
    environment:
      - PUID=1000
      - PGID=1000
    ports:
      - "8384:8384"
      - "22000:22000/tcp"
      - "22000:22000/udp"
      - "21027:21027/udp"
    volumes:
      - ./data:/var/syncthing
    restart: unless-stopped
`,
  },
  {
    id: 'home-assistant',
    label: 'Home Assistant',
    category: 'Home',
    icon: 'home',
    homepage: 'https://www.home-assistant.io',
    tags: ['smart home', 'automation'],
    description: 'One page for smart-home devices, automations and history.',
    about:
      'Talks to thousands of devices and services, keeps their history, and runs automations. Port 8123. It finds devices on the local network best when it runs on the host network, which Sett does not set for you.',
    name: 'home-assistant',
    compose: `services:
  homeassistant:
    image: ghcr.io/home-assistant/home-assistant:2026.12.3
    ports:
      - "8123:8123"
    volumes:
      - ./config:/config
      - /etc/localtime:/etc/localtime:ro
    restart: unless-stopped
`,
  },
  {
    id: 'vaultwarden',
    label: 'Vaultwarden',
    category: 'Security',
    icon: 'lock',
    homepage: 'https://github.com/dani-garcia/vaultwarden',
    tags: ['passwords', 'bitwarden'],
    description: 'A Bitwarden-compatible password vault, small enough for a homelab.',
    about:
      'Stores your passwords and passes them to the official Bitwarden apps and browser extensions. Port 8084. Turn sign-ups off once your account exists.',
    name: 'vaultwarden',
    compose: `services:
  vaultwarden:
    image: vaultwarden/server:1.38.0
    environment:
      # Turn sign-ups off once your account exists.
      - SIGNUPS_ALLOWED=true
    ports:
      - "8084:80"
    volumes:
      - ./data:/data
    restart: unless-stopped
`,
  },
  {
    id: 'gitea',
    label: 'Gitea',
    category: 'Development',
    icon: 'git',
    homepage: 'https://about.gitea.com',
    tags: ['git', 'issues', 'ci'],
    description: 'Your own Git server with a web page and its own SSH port.',
    about:
      'A lightweight GitHub-like service: repositories, issues, pull requests and actions. The web page is on 3000 and Git over SSH on 2222.',
    name: 'gitea',
    compose: `services:
  gitea:
    image: gitea/gitea:28.5.0
    environment:
      - USER_UID=1000
      - USER_GID=1000
    ports:
      - "3000:3000"
      - "2222:22"
    volumes:
      - ./data:/data
      - /etc/timezone:/etc/timezone:ro
      - /etc/localtime:/etc/localtime:ro
    restart: unless-stopped
`,
  },
  {
    id: 'nginx',
    label: 'nginx',
    category: 'Development',
    icon: 'globe',
    homepage: 'https://nginx.org',
    tags: ['web server', 'static'],
    description: 'Serves a small web page on port 8088.',
    about:
      'The standard web server. This entry serves a placeholder page, a starting point for a static site or a proxy you write yourself. Port 8088, because Sett itself uses 8080.',
    name: 'web-page',
    compose: `services:
  web:
    image: nginx:1.27-alpine
    ports:
      - "8088:80"
`,
  },
  {
    id: 'postgres',
    label: 'PostgreSQL',
    category: 'Development',
    icon: 'database',
    homepage: 'https://www.postgresql.org',
    tags: ['database', 'sql'],
    description: 'A database with a stored folder so its data survives updates.',
    about:
      'The database many self-hosted apps expect. Its password is made fresh for each install and kept in the stack’s .env file, which only administrators can read.',
    name: 'postgres-db',
    compose: `services:
  db:
    image: postgres:16-alpine
    environment:
      # The password lives in the stack's .env file, which only admins can read.
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
    volumes:
      - db-data:/var/lib/postgresql/data

volumes:
  db-data:
`,
    env: () => `POSTGRES_PASSWORD=${crypto.randomUUID()}\n`,
  },
  {
    id: 'uptime-kuma',
    label: 'Uptime Kuma',
    category: 'Monitoring',
    icon: 'heartbeat',
    homepage: 'https://uptime.kuma.pet',
    tags: ['uptime', 'status page'],
    overlap:
      'Sett has its own Monitors page and alerts. Install this only if you prefer Uptime Kuma.',
    description: 'A friendly uptime checker with a status page.',
    about:
      'Checks addresses and ports on a schedule and shows a green/red status page you can share. Port 3001.',
    name: 'uptime-kuma',
    compose: `services:
  uptime-kuma:
    image: louislam/uptime-kuma:2.5.13
    ports:
      - "3001:3001"
    volumes:
      - ./data:/app/data
    restart: unless-stopped
`,
  },
  {
    id: 'dozzle',
    label: 'Dozzle',
    category: 'Monitoring',
    icon: 'terminal',
    homepage: 'https://dozzle.dev',
    tags: ['logs', 'docker'],
    description: 'Reads every container log in one page, live.',
    about:
      'A tiny log viewer: it reads the Docker socket (read-only here) and shows every container’s output in the browser, with search and follow. Port 9999.',
    name: 'dozzle',
    compose: `services:
  dozzle:
    image: amir20/dozzle:v11.6.4
    ports:
      - "9999:8080"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    restart: unless-stopped
`,
  },
  {
    id: 'grafana',
    label: 'Grafana',
    category: 'Monitoring',
    icon: 'chart',
    homepage: 'https://grafana.com',
    tags: ['dashboards', 'charts'],
    description: 'Charts and dashboards for numbers you collect.',
    about:
      'Draws dashboards from data sources such as Prometheus or its own database. It stores dashboards itself; you still need something to collect the numbers. Port 3003, with a generated admin password in the .env file.',
    name: 'grafana',
    compose: `services:
  grafana:
    image: grafana/grafana:13.4.0
    environment:
      - GF_SECURITY_ADMIN_PASSWORD=\${GRAFANA_PASSWORD}
    ports:
      - "3003:3000"
    volumes:
      - grafana-data:/var/lib/grafana

volumes:
  grafana-data:
`,
    env: () => `GRAFANA_PASSWORD=${crypto.randomUUID().slice(0, 16)}\n`,
  },
  {
    id: 'pihole',
    label: 'Pi-hole',
    category: 'Network',
    icon: 'shield',
    homepage: 'https://pi-hole.net',
    tags: ['dns', 'ad blocking'],
    description: 'A DNS server for your whole network that blocks ads.',
    about:
      'Answers DNS for every device and drops known ad and tracker domains. Its admin page is on 8053. Point your router’s DNS at this machine when it works.',
    requires: 'Port 53 must be free. The system resolver often holds it already.',
    name: 'pihole',
    compose: `services:
  pihole:
    image: pihole/pihole:2026.12.0
    environment:
      - TZ=Etc/UTC
      - WEBPASSWORD: \${PIHOLE_PASSWORD}
    ports:
      - "53:53/tcp"
      - "53:53/udp"
      - "8053:80/tcp"
    volumes:
      - ./etc-pihole:/etc/pihole
      - ./etc-dnsmasq:/etc/dnsmasq.d
    cap_add:
      - NET_ADMIN
    restart: unless-stopped
`,
    env: () => `PIHOLE_PASSWORD=${crypto.randomUUID().slice(0, 16)}\n`,
  },
  {
    id: 'adguard-home',
    label: 'AdGuard Home',
    category: 'Network',
    icon: 'shield',
    homepage: 'https://adguard.com/adguard-home/overview.html',
    tags: ['dns', 'ad blocking'],
    description: 'The other well-known DNS ad blocker, with a setup wizard.',
    about:
      'A DNS server with filtering, per-client settings and a clean web UI. The first page is a setup wizard on port 3004; the DNS port is 53.',
    requires: 'Port 53 must be free. The system resolver often holds it already.',
    name: 'adguard-home',
    compose: `services:
  adguard:
    image: adguard/adguardhome:v0.107.80
    ports:
      - "53:53/tcp"
      - "53:53/udp"
      - "3004:3000/tcp"
    volumes:
      - ./work:/opt/adguardhome/work
      - ./conf:/opt/adguardhome/conf
    restart: unless-stopped
`,
  },
  {
    id: 'nginx-proxy-manager',
    label: 'Nginx Proxy Manager',
    category: 'Network',
    icon: 'proxy',
    homepage: 'https://nginxproxymanager.com',
    tags: ['reverse proxy', 'tls', 'certificates'],
    description: 'A web UI for a reverse proxy and its certificates.',
    about:
      'Puts a friendly page in front of nginx: add a hostname, point it at an app, and it fetches a Let’s Encrypt certificate. The admin page is on 8181 and needs ports 80 and 443.',
    requires: 'Ports 80 and 443 must be free.',
    name: 'npm',
    compose: `services:
  npm:
    image: jc21/nginx-proxy-manager:2.17.1
    ports:
      - "80:80"
      - "443:443"
      - "8181:81"
    volumes:
      - ./data:/data
      - ./letsencrypt:/etc/letsencrypt
    restart: unless-stopped
`,
  },
  {
    id: 'ntfy',
    label: 'ntfy',
    category: 'Notifications',
    icon: 'bell',
    homepage: 'https://ntfy.sh',
    tags: ['notifications', 'push'],
    description: 'Your own push server. Sett can send its alerts to it.',
    about:
      'Publishes messages to a topic and delivers them to phone and desktop apps. Add it in Sett’s Settings as an ntfy channel to get Sett’s own alerts. Port 2586.',
    name: 'ntfy',
    compose: `services:
  ntfy:
    image: binwiederhier/ntfy:v2.38.4
    command: serve
    ports:
      - "2586:80"
    volumes:
      - ./cache:/var/cache/ntfy
      - ./config:/etc/ntfy
    restart: unless-stopped
`,
  },
  {
    id: 'ollama-webui',
    label: 'Ollama + Open WebUI',
    category: 'AI',
    icon: 'robot',
    homepage: 'https://openwebui.com',
    tags: ['ai', 'chat', 'llm'],
    description: 'A local model server and a chat page in front of it.',
    about:
      'Ollama runs the models on this machine and Open WebUI is the chat page on port 3002. Models are downloaded on first use; a small one runs on a CPU, a good one wants a GPU.',
    requires: 'A model download needs several GB of disk and a lot of memory.',
    name: 'local-ai',
    compose: `services:
  ollama:
    image: ollama/ollama:0.40.25
    volumes:
      - ./ollama:/root/.ollama
    restart: unless-stopped
  webui:
    image: ghcr.io/open-webui/open-webui:v0.14.3
    environment:
      - OLLAMA_BASE_URL=http://ollama:11434
    ports:
      - "3002:8080"
    volumes:
      - ./webui:/app/backend/data
    depends_on:
      - ollama
    restart: unless-stopped
`,
  },
  {
    id: 'memos',
    label: 'Memos',
    category: 'Home',
    icon: 'book',
    homepage: 'https://usememos.com',
    tags: ['notes', 'journal'],
    description: 'A fast, private place for short notes.',
    about:
      'A lightweight note and journal app: write a line, tag it, search later. Port 5230, data in ./data.',
    name: 'memos',
    compose: `services:
  memos:
    image: neosmemo/memos:26.11.3
    ports:
      - "5230:5230"
    volumes:
      - ./data:/var/opt/memos
    restart: unless-stopped
`,
  },
  {
    id: 'freshrss',
    label: 'FreshRSS',
    category: 'Home',
    icon: 'rss',
    homepage: 'https://freshrss.org',
    tags: ['rss', 'feed reader'],
    description: 'A feed reader that keeps your subscriptions on your machine.',
    about:
      'Collects RSS and Atom feeds and reads them in a web page (port 8086) or in phone apps that speak the Google Reader API. It refreshes feeds on a schedule by itself.',
    name: 'freshrss',
    compose: `services:
  freshrss:
    image: freshrss/freshrss:1.31.0
    environment:
      - TZ=Etc/UTC
      - CRON_MIN=*/20
    ports:
      - "8086:80"
    volumes:
      - ./data:/var/www/FreshRSS/data
      - ./extensions:/var/www/FreshRSS/extensions
    restart: unless-stopped
`,
  },
  {
    id: 'homarr',
    label: 'Homarr',
    category: 'Management',
    icon: 'dashboard',
    homepage: 'https://homarr.dev',
    tags: ['dashboard', 'homepage'],
    overlap:
      'Sett’s Home page is your dashboard. Install this only if you want a second one for links.',
    description: 'A dashboard of tiles for everything on your network.',
    about:
      'A start page: icons and widgets for each app, with a search and simple integrations. Port 7575. Its encryption key is made fresh for each install.',
    name: 'homarr',
    compose: `services:
  homarr:
    image: ghcr.io/homarr-labs/homarr:v2.17.1
    environment:
      - SECRET_ENCRYPTION_KEY=\${HOMARR_KEY}
      - TZ=Etc/UTC
    ports:
      - "7575:7575"
    volumes:
      - ./appdata:/appdata
    restart: unless-stopped
`,
    env: () => `HOMARR_KEY=${crypto.randomUUID().replaceAll('-', '')}\n`,
  },
  {
    id: 'portainer',
    label: 'Portainer',
    category: 'Management',
    icon: 'box',
    homepage: 'https://www.portainer.io',
    tags: ['docker', 'containers'],
    overlap:
      'Sett already manages apps, stacks and containers. Install this only if you want a second tool for it.',
    description: 'A well-known container manager. Its page is on 9443 (https).',
    about:
      'Lists and edits containers, images, volumes and networks from a web page. It needs the Docker socket, which is root-equivalent, so keep it on your own network.',
    name: 'portainer',
    compose: `services:
  portainer:
    image: portainer/portainer-ce:2.45.6
    ports:
      - "9443:9443"
      - "8000:8000"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/data
    restart: unless-stopped
`,
  },
  {
    id: 'watchtower',
    label: 'Watchtower',
    category: 'Management',
    icon: 'server',
    homepage: 'https://containrrr.dev/watchtower',
    tags: ['updates', 'docker'],
    overlap:
      'Sett checks for new images and updates only when you ask. Watchtower updates on its own, which is the opposite choice.',
    description: 'Recreates containers when a newer image appears.',
    about:
      'Polls the registry and restarts containers with new images at 04:00 each day, removing the old ones. Convenient, and exactly how a homelab ends up debugging a broken update on a Saturday.',
    name: 'watchtower',
    compose: `services:
  watchtower:
    image: containrrr/watchtower:1.7.1
    environment:
      - WATCHTOWER_CLEANUP=true
      - WATCHTOWER_SCHEDULE=0 0 4 * * *
      - TZ=Etc/UTC
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    restart: unless-stopped
`,
  },
  {
    id: 'jellyseerr',
    label: 'Jellyseerr',
    category: 'Media',
    icon: 'tv',
    homepage: 'https://github.com/fallenbagel/jellyseerr',
    tags: ['media', 'requests', 'sonarr', 'radarr'],
    description: 'Ask for a film or show and it lands in the right library.',
    about:
      'A request page for the people you share your media server with. Connect it to Sonarr and Radarr once and anyone can ask for a title; you approve or it goes straight through. The first page on port 5055 is a short setup wizard.',
    requires: 'Sonarr or Radarr already running, to fetch what is asked for.',
    name: 'jellyseerr',
    compose: `services:
  jellyseerr:
    image: fallenbagel/jellyseerr:2.7
    ports:
      - "5055:5055"
    environment:
      - TZ=Etc/UTC
    volumes:
      - ./config:/app/config
    restart: unless-stopped
`,
  },
  {
    id: 'node-red',
    label: 'Node-RED',
    category: 'Home',
    icon: 'home',
    homepage: 'https://nodered.org',
    tags: ['automation', 'flows', 'iot', 'mqtt'],
    description: 'Wire devices and services together by dragging blocks.',
    about:
      'A low-code automation editor: drag a trigger, a condition and an action onto a canvas and it runs them for you. It speaks MQTT, HTTP, Home Assistant and hundreds of other nodes, and keeps every flow in one folder you can back up.',
    name: 'node-red',
    compose: `services:
  node-red:
    image: nodered/node-red:4.1.20-20
    ports:
      - "1880:1880"
    environment:
      - TZ=Etc/UTC
    volumes:
      - ./data:/data
    restart: unless-stopped
`,
  },
  {
    id: 'gotify',
    label: 'Gotify',
    category: 'Notifications',
    icon: 'bell',
    homepage: 'https://gotify.net',
    tags: ['push', 'notifications', 'android'],
    description: 'Send yourself a push notification from anything.',
    about:
      'A small push server: create an app token, POST a message to it, and the Gotify app on your phone shows it. Sett can use it as a notification channel, and so can any script or container that can make an HTTP call.',
    name: 'gotify',
    compose: `services:
  gotify:
    image: gotify/server:3.2.0
    ports:
      - "8070:80"
    environment:
      - TZ=Etc/UTC
      - GOTIFY_DEFAULTUSER_PASS=\${GOTIFY_ADMIN_PASSWORD}
    volumes:
      - ./data:/app/data
    restart: unless-stopped
`,
    env: () => `GOTIFY_ADMIN_PASSWORD=${crypto.randomUUID().slice(0, 16)}
`,
  },
  {
    id: 'dockge',
    label: 'Dockge',
    category: 'Management',
    icon: 'box',
    homepage: 'https://github.com/louislam/dockge',
    tags: ['compose', 'docker', 'stacks'],
    overlap:
      'Sett already creates, deploys and edits Compose stacks. Install Dockge only if you want a second, simpler editor on the side.',
    description: 'A tidy Compose stack editor with a file view.',
    about:
      'Lists your Compose projects, lets you start and stop them and edits their files in place. It mounts the Docker socket, which is root-equivalent, so keep it on your own network.',
    requires: 'The Docker socket (root-equivalent access).',
    name: 'dockge',
    compose: `services:
  dockge:
    image: louislam/dockge:1.5.0
    ports:
      - "5001:5001"
    environment:
      - DOCKGE_STACKS_DIR=/opt/stacks
      - TZ=Etc/UTC
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/app/data
      - ./stacks:/opt/stacks
    restart: unless-stopped
`,
  },
  {
    id: 'ollama',
    label: 'Ollama',
    category: 'AI',
    icon: 'robot',
    homepage: 'https://ollama.com',
    tags: ['ai', 'llm', 'local models'],
    description: 'Run language models on your own machine.',
    about:
      'Downloads and serves open language models over one HTTP API, so chat apps and scripts all talk to the same place. It has no sign-in of its own: keep it on your network, and give it a few GB of disk per model.',
    requires: 'Several GB of disk per model; a GPU makes it much faster.',
    name: 'ollama',
    compose: `services:
  ollama:
    image: ollama/ollama:0.40.25
    ports:
      - "11434:11434"
    environment:
      - OLLAMA_KEEP_ALIVE=24h
    volumes:
      - ./models:/root/.ollama
    restart: unless-stopped
`,
  },
  {
    id: 'glances',
    label: 'Glances',
    category: 'Monitoring',
    icon: 'chart',
    homepage: 'https://nicolargo.github.io/glances/',
    tags: ['monitoring', 'processes', 'docker'],
    overlap: 'Sett already shows CPU, memory, disk and network for every machine.',
    description: 'A live process and resource view in the browser.',
    about:
      'Shows what is using the processor, memory and disk right now, as a web page. It reads the host process list, so it can see more than Sett’s per-container numbers; useful when you are hunting one runaway process.',
    requires: 'Read access to the host process list (pid: host).',
    name: 'glances',
    compose: `services:
  glances:
    image: nicolargo/glances:5.0.0.1
    ports:
      - "61208:61208"
    environment:
      - GLANCES_OPT=-w
      - TZ=Etc/UTC
    pid: host
    restart: unless-stopped
`,
  },
  {
    id: 'traefik',
    label: 'Traefik',
    category: 'Network',
    icon: 'proxy',
    homepage: 'https://traefik.io',
    tags: ['reverse proxy', 'https', 'load balancer'],
    overlap: 'Sett is meant to sit behind your proxy, not replace it. This installs one.',
    description: 'A reverse proxy that routes by hostname and labels.',
    about:
      'Puts every app behind one address: add a label to a container and Traefik sends the right hostname to it, with certificates from Let’s Encrypt when you give it a domain. The dashboard is on 8082 here (port 80 is the entry point).',
    requires:
      'Port 80 free, the Docker socket (read-only here) and a domain pointing at this machine for HTTPS.',
    name: 'traefik',
    compose: `services:
  traefik:
    image: traefik:v3.8.3
    command:
      - --api.dashboard=true
      - --entrypoints.web.address=:80
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
    ports:
      - "80:80"
      - "8082:8080"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    restart: unless-stopped
`,
  },
  {
    id: '2fauth',
    label: '2FAuth',
    category: 'Security',
    icon: 'lock',
    homepage: 'https://docs.2fauth.app',
    tags: ['2fa', 'totp', 'authenticator'],
    description: 'Your two-factor codes in one page instead of one phone.',
    about:
      'A self-hosted authenticator: add the same QR codes you would scan into an app and read the six-digit codes from any browser. The database is one SQLite file in the data folder, so a backup of that folder is a backup of your codes.',
    requires:
      'Reachable at the address in APP_URL (localhost:8010 here); change it if you open it by IP.',
    name: '2fauth',
    compose: `services:
  twofauth:
    image: 2fauth/2fauth:9.1.0
    ports:
      - "8010:8000"
    environment:
      - APP_KEY=\${APP_KEY}
      - APP_URL=http://localhost:8010
      - AUTH_GUARD=web-guard
      - TZ=Etc/UTC
    volumes:
      - ./data:/2fauth
    restart: unless-stopped
`,
    env: () =>
      `APP_KEY=base64:${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}\n`,
  },
  {
    id: 'it-tools',
    label: 'IT-Tools',
    category: 'Development',
    icon: 'terminal',
    homepage: 'https://it-tools.tech',
    tags: ['tools', 'converters', 'encoders', 'generators'],
    description: 'A page of small developer tools: encoders, converters, generators.',
    about:
      'Dozens of one-job utilities in one page - hash a string, convert a timestamp, format JSON, generate a UUID or a QR code. Everything runs in your browser against this container, so nothing you paste leaves the machine.',
    name: 'it-tools',
    compose: `services:
  it-tools:
    image: corentinth/it-tools:2024.10.22-7ca5933
    ports:
      - "8085:80"
    restart: unless-stopped
`,
  },
  {
    id: 'linkding',
    label: 'Linkding',
    category: 'Files',
    icon: 'book',
    homepage: 'https://linkding.link',
    tags: ['bookmarks', 'links', 'archive', 'read later'],
    description: 'Your bookmarks, searchable, with tags and an archive.',
    about:
      'Saves a link with one click, keeps a readable copy of the page, and searches titles, tags and text. The admin account is created on first start from the two LD_SUPERUSER variables (the password is made fresh here), and everything lives in one folder you can back up.',
    name: 'linkding',
    compose: `services:
  linkding:
    image: sissbruecker/linkding:1.47.0
    ports:
      - "9090:9090"
    environment:
      - LD_SUPERUSER_NAME=admin
      - LD_SUPERUSER_PASSWORD=\${LINKDING_ADMIN_PASSWORD}
    volumes:
      - ./data:/etc/linkding/data
    restart: unless-stopped
`,
    env: () => `LINKDING_ADMIN_PASSWORD=${crypto.randomUUID().slice(0, 16)}\n`,
  },
  {
    id: 'stirling-pdf',
    label: 'Stirling PDF',
    category: 'Files',
    icon: 'book',
    homepage: 'https://www.stirlingpdf.com',
    tags: ['pdf', 'ocr', 'merge', 'compress'],
    description: 'Merge, split, compress and OCR PDFs without uploading them.',
    about:
      'A local PDF workbench: combine, split, rotate, compress, sign, OCR and convert documents. The files are processed by this container and handed straight back, so a private document never goes to an online converter.',
    name: 'stirling-pdf',
    compose: `services:
  stirling-pdf:
    image: stirlingtools/stirling-pdf:3.6.2
    ports:
      - "8086:8080"
    environment:
      - TZ=Etc/UTC
    restart: unless-stopped
`,
  },
  {
    id: 'caddy',
    label: 'Caddy',
    category: 'Network',
    icon: 'proxy',
    homepage: 'https://caddyserver.com',
    tags: ['reverse proxy', 'https', 'web server'],
    overlap: 'Sett is meant to sit behind your proxy, not replace it. This installs one.',
    description: 'A small web server and reverse proxy with automatic HTTPS.',
    about:
      'Serves files and puts apps behind one address, getting and renewing TLS certificates on its own once a domain points here. A starter Caddyfile answers on port 80; edit caddy/Caddyfile from the Files tab to add sites, then restart the stack.',
    requires: 'Ports 80 and 443 free. A domain pointing at this machine for automatic HTTPS.',
    name: 'caddy',
    compose: `services:
  caddy:
    image: caddy:2.11.9
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    command:
      - sh
      - -c
      - |
        if [ ! -f /etc/caddy/Caddyfile ]; then
          echo ':80 {' > /etc/caddy/Caddyfile
          echo '  respond "Sett is here. Edit caddy/Caddyfile." 200' >> /etc/caddy/Caddyfile
          echo '}' >> /etc/caddy/Caddyfile
        fi
        exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
    volumes:
      - ./caddy:/etc/caddy
      - ./data:/data
      - ./config:/config
    restart: unless-stopped
`,
  },
  {
    id: 'changedetection',
    label: 'Changedetection.io',
    category: 'Monitoring',
    icon: 'globe',
    homepage: 'https://changedetection.io',
    tags: ['web monitoring', 'watch', 'notifications'],
    overlap: 'Sett watches machines; this watches web pages. Useful together.',
    description: 'Watch a web page and get told when it changes.',
    about:
      'Give it a URL, choose what part matters, and it checks on a schedule and tells you (mail, ntfy, Discord, webhook) when the text changes. Handy for restock pages, docs and price lists, and everything it saw is kept in one data folder.',
    name: 'changedetection',
    compose: `services:
  changedetection:
    image: dgtlmoon/changedetection.io:0.71.5
    ports:
      - "5000:5000"
    environment:
      - TZ=Etc/UTC
    volumes:
      - ./data:/datastore
    restart: unless-stopped
`,
  },
  {
    id: 'transmission',
    label: 'Transmission',
    category: 'Downloads',
    icon: 'download',
    homepage: 'https://transmissionbt.com',
    tags: ['torrent', 'bittorrent', 'magnet'],
    description: 'The familiar BitTorrent client, with its web page.',
    about:
      'A lightweight downloader for torrents and magnet links, reachable at port 9091. Drop a file in the watch folder and it starts; the settings live in one config folder you can back up.',
    requires: 'Port 51413 open (tcp and udp) for peers to reach you.',
    name: 'transmission',
    compose: `services:
  transmission:
    image: linuxserver/transmission:4.1.5
    ports:
      - "9091:9091"
      - "51413:51413"
      - "51413:51413/udp"
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Etc/UTC
    volumes:
      - ./config:/config
      - ./downloads:/downloads
      - ./watch:/watch
    restart: unless-stopped
`,
  },
  {
    id: 'bazarr',
    label: 'Bazarr',
    category: 'Downloads',
    icon: 'tv',
    homepage: 'https://www.bazarr.media',
    tags: ['subtitles', 'media', 'sonarr', 'radarr'],
    description: 'Finds subtitles for everything Sonarr and Radarr bring in.',
    about:
      'Connects to your series and film managers, searches subtitle providers in your languages, and drops the right file beside each video. One page on 6767, one config folder, and it keeps working in the background.',
    requires: 'Sonarr or Radarr for the library it follows.',
    name: 'bazarr',
    compose: `services:
  bazarr:
    image: linuxserver/bazarr:1.6.3
    ports:
      - "6767:6767"
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Etc/UTC
    volumes:
      - ./config:/config
      - ./media:/media
    restart: unless-stopped
`,
  },
  {
    id: 'lidarr',
    label: 'Lidarr',
    category: 'Downloads',
    icon: 'music',
    homepage: 'https://lidarr.audio',
    tags: ['music', 'library', 'downloads'],
    description: 'Watches for albums and keeps your music library tidy.',
    about:
      'The Sonarr of music: it follows the artists you add, searches indexers for releases, and renames and files what arrives. Its page is on 8686, and the library, config and downloads are three folders you choose.',
    name: 'lidarr',
    compose: `services:
  lidarr:
    image: linuxserver/lidarr:3.1.6
    ports:
      - "8686:8686"
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Etc/UTC
    volumes:
      - ./config:/config
      - ./music:/music
      - ./downloads:/downloads
    restart: unless-stopped
`,
  },
  {
    id: 'jackett',
    label: 'Jackett',
    category: 'Downloads',
    icon: 'globe',
    homepage: 'https://github.com/Jackett/Jackett',
    tags: ['indexer', 'torznab', 'search'],
    description: 'One indexer proxy for the download managers.',
    about:
      'Speaks to hundreds of trackers and Usenet indexers and hands them to Sonarr, Radarr, Lidarr and the rest as one clean Torznab feed. Its page is on 9117; add your indexers there once.',
    name: 'jackett',
    compose: `services:
  jackett:
    image: linuxserver/jackett:0.25.242
    ports:
      - "9117:9117"
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Etc/UTC
    volumes:
      - ./config:/config
      - ./downloads:/downloads
    restart: unless-stopped
`,
  },
  {
    id: 'komga',
    label: 'Komga',
    category: 'Files',
    icon: 'book',
    homepage: 'https://komga.org',
    tags: ['comics', 'manga', 'ebooks', 'reader'],
    description: 'A shelf and reader for comics, manga and ebooks.',
    about:
      'Point it at a folder of CBZ, CBR, EPUB or PDF files and it fetches covers and series names, then reads them in the browser or in a phone app. On 25600, with the library and its own database in two folders.',
    name: 'komga',
    compose: `services:
  komga:
    image: gotson/komga:1.30.3
    ports:
      - "25600:25600"
    environment:
      - TZ=Etc/UTC
    volumes:
      - ./config:/config
      - ./data:/data
    restart: unless-stopped
`,
  },
  {
    id: 'miniflux',
    label: 'Miniflux',
    category: 'Files',
    icon: 'rss',
    homepage: 'https://miniflux.app',
    tags: ['rss', 'feeds', 'reader'],
    description: 'A fast, no-nonsense RSS reader.',
    about:
      'One page of unread entries, keyboard-driven and quick, on port 8088. It keeps a PostgreSQL database beside it in this stack, and the first start creates the admin account from the two generated passwords in the .env file. Import your feeds from an OPML export.',
    requires: 'Nothing extra: the database runs beside it in the same stack.',
    name: 'miniflux',
    compose: `services:
  miniflux:
    image: miniflux/miniflux:2.3.6
    ports:
      - "8088:8080"
    environment:
      - DATABASE_URL=postgres://miniflux:\${MINIFLUX_DB_PASSWORD}@db/miniflux?sslmode=disable
      - RUN_MIGRATIONS=1
      - CREATE_ADMIN=1
      - ADMIN_USERNAME=admin
      - ADMIN_PASSWORD=\${MINIFLUX_ADMIN_PASSWORD}
    depends_on:
      db:
        condition: service_healthy
    restart: unless-stopped
  db:
    image: postgres:16.16-alpine
    environment:
      - POSTGRES_USER=miniflux
      - POSTGRES_PASSWORD=\${MINIFLUX_DB_PASSWORD}
      - POSTGRES_DB=miniflux
    volumes:
      - ./db:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "miniflux"]
      interval: 10s
      retries: 5
    restart: unless-stopped
`,
    env: () =>
      `MINIFLUX_DB_PASSWORD=${crypto.randomUUID().slice(0, 16)}\nMINIFLUX_ADMIN_PASSWORD=${crypto.randomUUID().slice(0, 16)}\n`,
  },
  {
    id: 'deluge',
    label: 'Deluge',
    category: 'Downloads',
    icon: 'download',
    homepage: 'https://deluge-torrent.org',
    tags: ['torrent', 'bittorrent'],
    description: 'A lightweight BitTorrent client with a web page.',
    about:
      'Small and quick, with a plugin-friendly web UI on port 8112. Configuration and downloads live in two folders, so the whole client is one backup away.',
    requires: 'Port 6881 open (tcp and udp) for peers to reach you.',
    name: 'deluge',
    compose: `services:
  deluge:
    image: linuxserver/deluge:2.2.0
    ports:
      - "8112:8112"
      - "6881:6881"
      - "6881:6881/udp"
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Etc/UTC
    volumes:
      - ./config:/config
      - ./downloads:/downloads
    restart: unless-stopped
`,
  },
  {
    id: 'nzbget',
    label: 'NZBGet',
    category: 'Downloads',
    icon: 'download',
    homepage: 'https://nzbget.com',
    tags: ['usenet', 'nzb', 'downloads'],
    description: 'A fast Usenet downloader.',
    about:
      'Takes NZB files from a watch folder or a URL and pulls them from your Usenet provider, unpacks and repairs them as they arrive. The web page is on 6789 and the settings are one config file.',
    requires: 'A Usenet provider account, entered on its settings page.',
    name: 'nzbget',
    compose: `services:
  nzbget:
    image: linuxserver/nzbget:26.3.20261218
    ports:
      - "6789:6789"
    environment:
      - PUID=1000
      - PGID=1000
      - TZ=Etc/UTC
    volumes:
      - ./config:/config
      - ./downloads:/downloads
    restart: unless-stopped
`,
  },
  {
    id: 'emby',
    label: 'Emby',
    category: 'Media',
    icon: 'movie',
    homepage: 'https://emby.media',
    tags: ['media', 'films', 'music', 'streaming'],
    description: 'A media server for films, shows, music and photos.',
    about:
      'Point it at your media folders and it fetches artwork, subtitles and descriptions, then streams to any browser, TV or phone app. The first page on 8096 is a short setup wizard; some players and features are Emby Premiere only.',
    name: 'emby',
    compose: `services:
  emby:
    image: emby/embyserver:4.11.0.27
    ports:
      - "8096:8096"
      - "8920:8920"
    environment:
      - UID=1000
      - GID=1000
      - TZ=Etc/UTC
    volumes:
      - ./config:/config
      - ./media:/mnt/share1
    restart: unless-stopped
`,
  },
];

export function templateById(id: string | null): StackTemplate | null {
  return STACK_TEMPLATES.find((entry) => entry.id === id) ?? null;
}

/** The Select's grouped options, one group per category. */
export function groupedTemplates(): { group: string; items: { value: string; label: string }[] }[] {
  const groups = new Map<string, { value: string; label: string }[]>();
  for (const template of STACK_TEMPLATES) {
    const items = groups.get(template.category) ?? [];
    items.push({ value: template.id, label: template.label });
    groups.set(template.category, items);
  }
  return [...groups.entries()].map(([group, items]) => ({ group, items }));
}

/** What an entry will create, read from its own Compose file for the detail view. */
export type TemplateSpecs = { services: string[]; ports: string[]; folders: string[] };

export function specsOf(template: StackTemplate): TemplateSpecs {
  const services: string[] = [];
  const ports: string[] = [];
  const folders: string[] = [];
  let current: string | null = null;
  for (const line of template.compose.split('\n')) {
    const service = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (service?.[1]) {
      current = service[1];
      services.push(current);
      continue;
    }
    if (current === null) continue;
    const port = /^\s+- "?(\d{1,5}:\d{1,5}(?:\/(?:tcp|udp))?)"?\s*$/.exec(line);
    if (port?.[1]) ports.push(port[1]);
    const folder = /^\s+- (\.\/[^:]+):/.exec(line);
    if (folder?.[1]) folders.push(folder[1]);
  }
  return { services, ports, folders };
}
