import { useComputedColorScheme } from '@mantine/core';
import {
  IconArrowsExchange,
  IconBell,
  IconBook,
  IconBox,
  IconChartLine,
  IconCloud,
  IconDatabase,
  IconDeviceTv,
  IconDownload,
  IconGitBranch,
  IconGlobe,
  IconHeartbeat,
  IconHome,
  IconLayoutDashboard,
  IconLock,
  IconMovie,
  IconMusic,
  IconNetwork,
  IconRefresh,
  IconRobot,
  IconRss,
  IconServer,
  IconShield,
  IconTerminal2,
} from '@tabler/icons-react';
import {
  siAdguard,
  siCaddy,
  siEmby,
  siDeluge,
  siTransmission,
  siChangedetection,
  siAudiobookshelf,
  siGitea,
  siFreshrss,
  siGrafana,
  siHomarr,
  siHomeassistant,
  siJellyfin,
  siNextcloud,
  siNodered,
  siNginx,
  siNginxproxymanager,
  siNtfy,
  siOllama,
  siPihole,
  siPortainer,
  siPostgresql,
  siQbittorrent,
  siRadarr,
  siSonarr,
  siSyncthing,
  siTraefikproxy,
  siUptimekuma,
  siVaultwarden,
  siWatchtower,
} from 'simple-icons';
import type { ReactNode } from 'react';

import dockgeLogo from '../catalogue-icons/dockge.svg';
import dozzleLogo from '../catalogue-icons/dozzle.svg';
import gotifyLogo from '../catalogue-icons/gotify.png';
import jellyseerrLogo from '../catalogue-icons/jellyseerr.svg';
import memosLogo from '../catalogue-icons/memos.svg';

import { ICON_NAMES, type IconName } from '../stack-catalogue';

type BrandIcon = { title: string; hex: string; path: string };

/**
 * Official logos from Simple Icons (CC0), keyed by catalogue id. An app with
 * no logo there keeps a drawn icon; a made-up logo would be worse.
 */
const BRAND: Record<string, BrandIcon> = {
  jellyfin: siJellyfin,
  audiobookshelf: siAudiobookshelf,
  sonarr: siSonarr,
  radarr: siRadarr,
  qbittorrent: siQbittorrent,
  nextcloud: siNextcloud,
  syncthing: siSyncthing,
  'home-assistant': siHomeassistant,
  vaultwarden: siVaultwarden,
  gitea: siGitea,
  nginx: siNginx,
  postgres: siPostgresql,
  'uptime-kuma': siUptimekuma,
  grafana: siGrafana,
  pihole: siPihole,
  'adguard-home': siAdguard,
  'nginx-proxy-manager': siNginxproxymanager,
  ntfy: siNtfy,
  freshrss: siFreshrss,
  homarr: siHomarr,
  // Open WebUI has no logo in Simple Icons; its entry keeps the drawn robot,
  // and plain Ollama gets the llama below.
  ollama: siOllama,
  'node-red': siNodered,
  traefik: siTraefikproxy,
  portainer: siPortainer,
  watchtower: siWatchtower,
  caddy: siCaddy,
  emby: siEmby,
  deluge: siDeluge,
  transmission: siTransmission,
  changedetection: siChangedetection,
};

/**
 * Official logos kept in this repo (`catalogue-icons/`), for apps Simple Icons
 * does not carry. Each one's source and licence is in that folder's README.
 */
const LOCAL_LOGOS: Record<string, string> = {
  dozzle: dozzleLogo,
  memos: memosLogo,
  dockge: dockgeLogo,
  jellyseerr: jellyseerrLogo,
  gotify: gotifyLogo,
};

const DRAWN: Record<IconName, ReactNode> = {
  movie: <IconMovie size={22} />,
  music: <IconMusic size={22} />,
  tv: <IconDeviceTv size={22} />,
  download: <IconDownload size={22} />,
  cloud: <IconCloud size={22} />,
  sync: <IconRefresh size={22} />,
  home: <IconHome size={22} />,
  lock: <IconLock size={22} />,
  git: <IconGitBranch size={22} />,
  heartbeat: <IconHeartbeat size={22} />,
  terminal: <IconTerminal2 size={22} />,
  network: <IconNetwork size={22} />,
  bell: <IconBell size={22} />,
  robot: <IconRobot size={22} />,
  box: <IconBox size={22} />,
  database: <IconDatabase size={22} />,
  globe: <IconGlobe size={22} />,
  book: <IconBook size={22} />,
  rss: <IconRss size={22} />,
  chart: <IconChartLine size={22} />,
  shield: <IconShield size={22} />,
  dashboard: <IconLayoutDashboard size={22} />,
  proxy: <IconArrowsExchange size={22} />,
  server: <IconServer size={22} />,
};

if (Object.keys(DRAWN).length !== ICON_NAMES.length) {
  // A missing entry is a type error already; this keeps the check honest at runtime too.
  throw new Error('The drawn icon list and ICON_NAMES disagree.');
}

function luminance(hex: string): number {
  const channels = [0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const [r, g, b] = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/**
 * The brand colour, except when it would vanish into the surface: a black
 * logo on the dark scheme is drawn light, a white one on the light scheme dark.
 */
function readable(hex: string, scheme: 'light' | 'dark'): string {
  const value = luminance(hex);
  if (scheme === 'dark' && value < 0.18) return '#e9ecef';
  if (scheme === 'light' && value > 0.82) return '#343a40';
  return `#${hex}`;
}

export function AppIcon({
  id,
  fallback,
  size = 22,
}: {
  id: string;
  fallback: IconName;
  size?: number;
}) {
  const scheme = useComputedColorScheme('light');
  const local = LOCAL_LOGOS[id];
  if (local) {
    // The app's name is written next to the icon, so the image itself is decorative.
    return (
      <img
        src={local}
        alt=""
        width={size}
        height={size}
        style={{ display: 'block', objectFit: 'contain' }}
      />
    );
  }
  const brand = BRAND[id];
  if (!brand) return <>{DRAWN[fallback]}</>;
  return (
    <svg
      role="img"
      aria-label={`${brand.title} logo`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={readable(brand.hex, scheme)}
      style={{ display: 'block' }}
    >
      <path d={brand.path} />
    </svg>
  );
}
