export type MediaMode = 'vod' | 'live';

export interface LiveSource {
  id: string;
  name: string;
  key?: string;
}

export interface VodSource {
  id: string;
  key?: string;
  name: string;
  searchable?: boolean;
  categoryRequired?: boolean;
  quarkLogin?: boolean;
  baiduLogin?: boolean;
}

export interface SubscriptionConfig {
  id: string;
  lives: LiveSource[];
  sites: VodSource[];
}

export interface CategoryOption {
  id: string;
  name: string;
}

export interface LiveChannelItem {
  id: string;
  name: string;
  logo?: string;
  group: string;
  lineCount: number;
}

export interface VodCatalogItem {
  id: string;
  title: string;
  image?: string;
  subtitle?: string;
}

export interface VodCatalogResponse {
  categories: CategoryOption[];
  items: VodCatalogItem[];
  more: boolean;
}

export interface SearchEvent {
  type: 'start' | 'source' | 'page' | 'done';
  total?: number;
  live?: boolean;
  source?: LiveSource | VodSource;
  items?: Array<LiveChannelItem | VodCatalogItem>;
  failed?: boolean;
  homepage?: boolean;
  scope?: 'home' | 'catalog' | string;
}

export interface SearchCardResult {
  key: string;
  live: boolean;
  source: LiveSource | VodSource;
  item: LiveChannelItem | VodCatalogItem;
  qualifier: string;
}

export interface SubtitleTrackSpec {
  lang: string;
  label: string;
}

export interface CompatibleMediaInfo {
  codec: string;
  audio: boolean;
  subtitles: SubtitleTrackSpec[];
  duration: number;
}

export interface QualityOption {
  id: string;
  name: string;
}

export interface ExternalSubtitleItem {
  id: string;
  name: string;
}

export interface EpisodeItem {
  name: string;
  id?: string;
  url?: string;
  hls?: boolean;
  size?: number;
  compatible?: CompatibleMediaInfo;
  qualities?: QualityOption[];
  externalSubtitles?: ExternalSubtitleItem[];
}

export interface PlayLine {
  name: string;
  episodes: EpisodeItem[];
}

export interface MediaDetail {
  title: string;
  subtitle?: string;
  description?: string;
  lines: PlayLine[];
  action?: string;
}

export interface LibrarySnapshot {
  mode: MediaMode;
  selected: { live: string; vod: string };
  category: string;
  page: number;
  searchTerm: string;
  sourceSearch: boolean;
  scroll: number;
}
