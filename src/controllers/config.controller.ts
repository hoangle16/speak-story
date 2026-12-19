import { Request, Response } from "express";
import { configService } from "../services/config.service";
import { scrapeWithConfig } from "../services/story.service";
import { ScraperConfig } from "../interfaces/scraper.interface";

// Only these fields may come from the client. Flags such as autoDetected /
// verified / autoAliases are managed by the server.
const pickClientFields = (body: any): ScraperConfig => {
  const cfg: ScraperConfig = { domain: body.domain, selectors: body.selectors };
  if (Array.isArray(body.aliases) && body.aliases.length) cfg.aliases = body.aliases;
  if (body.chapterNumber) cfg.chapterNumber = body.chapterNumber;
  return cfg;
};

export const getAllConfigs = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const configs = await configService.getAllConfigs();
    res.json(configs);
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch configs" });
  }
};

export const getConfig = async (req: Request, res: Response): Promise<void> => {
  try {
    const config = await configService.getConfig(req.params.key);
    if (!config) {
      res.status(404).json({ error: "Config not found" });
      return;
    }
    res.json(config);
  } catch (error) {
    res.status(404).json({ error: "Config not found" });
  }
};

export const addConfig = async (req: Request, res: Response): Promise<void> => {
  try {
    const { key } = req.params;
    const config = pickClientFields(req.body);

    if (!configService.validateConfig(config)) {
      res.status(400).json({ error: "Invalid config format" });
      return;
    }

    await configService.addConfig(key, config);
    res.status(201).json({ message: "Config added successfully" });
  } catch (error) {
    res.status(500).json({ error: "Failed to add config" });
  }
};

export const updateConfig = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const { key } = req.params;
    const config = pickClientFields(req.body);
    if (!configService.validateConfig(config)) {
      res.status(400).json({ error: "Invalid config format" });
      return;
    }
    const existing = await configService.getConfig(key);

    // Firebase update() only touches the keys it is given, so keys that the
    // form omitted (e.g. chapterNumber after switching to CSS selectors, or
    // removed aliases) must be sent as null to actually be deleted.
    const aliases = config.aliases ?? [];
    const autoAliases = (existing?.autoAliases ?? []).filter((a) =>
      aliases.includes(a)
    );
    const payload = {
      domain: config.domain,
      selectors: config.selectors,
      aliases: aliases.length ? aliases : null,
      chapterNumber: config.chapterNumber ?? null,
      autoAliases: autoAliases.length ? autoAliases : null,
    };
    await configService.updateConfig(key, payload as unknown as Partial<ScraperConfig>);
    res.status(200).json({ message: "Config updated successfully" });
  } catch (error) {
    res.status(500).json({ error: "Failed to update config" });
  }
};

export const removeConfig = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const deleted = await configService.removeConfig(req.params.key);
    if (!deleted) {
      res.status(404).json({ error: "Config not found" });
      return;
    }
    res.json({ message: "Config deleted successfully." });
  } catch (error) {
    res.status(500).json({ error: "Failed to delete config" });
  }
};

export const verifyConfig = async (
  req: Request,
  res: Response
): Promise<void> => {
  try {
    const verified = req.body?.verified !== false;
    const found = await configService.setVerified(req.params.key, verified);
    if (!found) {
      res.status(404).json({ error: "Config not found" });
      return;
    }
    res.json({ message: verified ? "Config verified" : "Verification removed" });
  } catch (error) {
    res.status(500).json({ error: "Failed to update verification" });
  }
};

/** Runs the scraper with this config on a sample chapter URL and returns a preview. */
export const testConfig = async (
  req: Request,
  res: Response
): Promise<void> => {
  const url = String(req.body?.url ?? "").trim();
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) throw new Error();
  } catch {
    res.status(400).json({ error: "Please enter a valid http(s) chapter URL" });
    return;
  }

  try {
    const config = await configService.getConfig(req.params.key);
    if (!config) {
      res.status(404).json({ error: "Config not found" });
      return;
    }
    const story = await scrapeWithConfig(url, config);
    const content = story.content.replace(/\n\.Cách chương$/, "");
    res.json({
      ok: true,
      method: config.chapterNumber ? "chapterNumber" : "selectors",
      title: story.currentChapter.title,
      contentLength: content.length,
      head: content.slice(0, 300),
      tail: content.slice(-200),
      nextChapter: story.nextChapter,
      prevChapter: story.prevChapter,
    });
  } catch (error) {
    res.status(200).json({
      ok: false,
      error: error instanceof Error ? error.message : "Scrape failed",
    });
  }
};
