export interface Chapter {
  url: string | null;
  title: string | null;
}

export interface StoryContent {
  content: string;
  currentChapter: Chapter;
  nextChapter: Chapter;
  prevChapter: Chapter;
}

export interface SelectorConfig {
  cheerio: string;
  puppeteer: string;
}

export interface ChapterNumberPattern {
  regex: string;
  groupIndex: number;
}

export interface ScraperConfig {
  domain: string;
  // Other hostnames (old domains/TLDs, rebrands, etc.) that should resolve
  // to this same config. Populated either manually via the admin UI or
  // automatically by the self-healing domain detection in story.service.ts.
  aliases?: string[];
  // true when the selectors were guessed by selector-detector.ts rather than
  // entered by hand - worth a glance in the Configs page if a site misbehaves.
  autoDetected?: boolean;
  // Admin confirmed that the
  // auto-detected selectors really work.
  verified?: boolean;
  verifiedAt?: number;
  // When/from which chapter URL the selectors were auto-detected.
  detectedAt?: number;
  detectedFrom?: string;
  // Subset of `aliases` that the system added by itself (redirect / selector
  // fingerprint) and that nobody has confirmed yet.
  autoAliases?: string[];
  selectors: {
    content: string;
    title: string;
    nextChapter?: SelectorConfig;
    prevChapter?: SelectorConfig;
  };
  chapterNumber?: {
    pattern: ChapterNumberPattern;
  };
}
