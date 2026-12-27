import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fetch as undiciFetch, type Dispatcher } from 'undici';
import { createDnsDispatcher } from '../network/dns-dispatcher';
import type { Pool, PoolsApiResponse, PoolToken } from './pools.types';
import { log } from 'node:console';

const tokenAddressPattern = /^0x[0-9a-f]{40}$/i;

interface MonitorConfig {
  apiBaseUrl: string;
  chainIds: string;
  pages: number;
  limit: number;
  minApr: number;
  minEarnFee: number;
  minVolume: number;
  telegramBotToken: string;
  telegramChatId: string;
  telegramMessageThreadId?: number;
  requestTimeoutMs: number;
  notifyCooldownMs: number;
  notifyStorePath: string;
}

interface NotifyState {
  notifiedAt: number;
  volume: number;
}

@Injectable()
export class PoolsMonitorService implements OnModuleInit {
  private readonly logger = new Logger(PoolsMonitorService.name);
  private running = false;
  private readonly notifyState = new Map<string, NotifyState>();
  private readonly config: MonitorConfig;
  private readonly kyberDispatcher?: Dispatcher;
  private readonly volumeGrowthRatioForRenotify = 0.2;

  constructor() {
    this.kyberDispatcher = createDnsDispatcher(process.env.DNS_SERVERS);
    this.config = {
      apiBaseUrl:
        process.env.KYBER_EARN_API_BASE_URL ??
        'https://earn-service.kyberswap.com/api/v1/explorer/pools',
      chainIds: process.env.KYBER_CHAIN_IDS ?? '8453,56',
      pages: this.readNumber('POOL_PAGES', 5),
      limit: this.readNumber('POOL_LIMIT', 10),
      minApr: this.readNumber('POOL_MIN_APR', 3000),
      minEarnFee: this.readNumber('POOL_MIN_EARN_FEE', 1000),
      minVolume: this.readNumber('POOL_MIN_VOLUME', 100_000),
      telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
      telegramChatId: process.env.TELEGRAM_CHAT_ID ?? '',
      telegramMessageThreadId: this.readOptionalNumber(
        'POOL_MONITOR_TELEGRAM_MESSAGE_THREAD_ID',
      ),
      requestTimeoutMs: Math.max(
        this.readNumber('POOL_REQUEST_TIMEOUT_MS', 15_000),
        1,
      ),
      notifyCooldownMs: this.readNumber(
        'POOL_NOTIFY_COOLDOWN_MS',
        1 * 24 * 60 * 60_000,
      ),
      notifyStorePath: process.env.POOL_NOTIFY_STORE_PATH ?? 'data/pool-notify.json',
    };
  }

  async onModuleInit(): Promise<void> {
    await this.loadNotifiedState();
    await this.runOnce();
  }

  @Cron('*/15 * * * *')
  private async runOnce(): Promise<void> {
    if (this.running) {
      this.logger.log('skip run: previous run still in progress.');
      return;
    }
    this.running = true;
    const startedAt = Date.now();
    this.logger.log(
      `run start: pages=${this.config.pages} limit=${this.config.limit} chainIds=${this.config.chainIds}`,
    );
    try {
      const pools = await this.fetchPools();
      this.logger.log(`fetched pools: ${pools.length}`);
      const filtered = pools.filter((pool) => this.matches(pool));
      this.logger.log(`matched filters: ${filtered.length}`);
      const deduped = this.applyCooldown(filtered);
      this.logger.log(`after cooldown: ${deduped.length}`);
      if (deduped.length === 0) {
        this.logger.log('no pools to notify.');
        return;
      }

      if (!this.config.telegramBotToken || !this.config.telegramChatId) {
        this.logger.warn('TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set. Skipping notify.');
        return;
      }

      for (const [index, pool] of deduped.entries()) {
        if (index > 0) await this.delay(1100);
        try {
          await this.notifyTelegram(pool);
        } catch (error) {
          this.logger.error(`notify failed for ${pool.address}`, this.formatError(error));
          continue;
        }
        this.notifyState.set(pool.address.toLowerCase(), {
          notifiedAt: Date.now(),
          volume: pool.volume,
        });
        await this.persistNotifiedState();
        this.logger.log(`notified pool: ${pool.address}`);
      }
    } catch (error) {
      this.logger.error('run failed', this.formatError(error));
    } finally {
      const elapsedMs = Date.now() - startedAt;
      this.logger.log(`run end: ${elapsedMs}ms`);
      this.running = false;
    }
  }

  private async fetchPools(): Promise<Pool[]> {
    const pools: Pool[] = [];

    for (let page = 1; page <= this.config.pages; page += 1) {
      const params = new URLSearchParams({
        chainIds: this.config.chainIds,
        page: String(page),
        limit: String(this.config.limit),
        interval: '24h',
        protocol: '',
        tag: '',
        sortBy: 'earn_fee',
        orderBy: 'DESC',
        q: '',
      });

      const url = `${this.config.apiBaseUrl}?${params.toString()}`;
      console.log("url = " + url);
      const response = await undiciFetch(url, {
        dispatcher: this.kyberDispatcher,
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      });
      if (!response.ok) {
        throw new Error(`Pools API failed: ${response.status} ${response.statusText}`);
      }

      const body = (await response.json()) as PoolsApiResponse;
      if (body.code !== 0 || !body.data?.pools) {
        throw new Error(`Pools API error: ${body.message || 'unknown error'}`);
      }

      pools.push(...body.data.pools);

      if (page < this.config.pages) {
        await this.delay(5000);
      }
    }

    return pools;
  }

  private matches(pool: Pool): boolean {
    return (
      pool.apr >= this.config.minApr &&
      pool.earnFee >= this.config.minEarnFee &&
      pool.volume >= this.config.minVolume
    );
  }

  private applyCooldown(pools: Pool[]): Pool[] {
    const now = Date.now();
    return pools.filter((pool) => {
      const key = pool.address.toLowerCase();
      const state = this.notifyState.get(key);
      if (!state) {
        return true;
      }

      const volumeGrowthBase = Math.max(state.volume, 0);
      const volumeIncreaseThreshold =
        volumeGrowthBase * (1 + this.volumeGrowthRatioForRenotify);
      if (pool.volume >= volumeIncreaseThreshold) {
        return true;
      }

      if (this.config.notifyCooldownMs <= 0) {
        return false;
      }

      return now - state.notifiedAt >= this.config.notifyCooldownMs;
    });
  }

  private async loadNotifiedState(): Promise<void> {
    const filePath = this.resolveStorePath();
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      const data = JSON.parse(raw) as Record<
        string,
        number | { notifiedAt?: number; volume?: number }
      >;
      for (const [address, value] of Object.entries(data)) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          this.notifyState.set(address.toLowerCase(), {
            notifiedAt: value,
            volume: 0,
          });
          continue;
        }

        if (
          value &&
          typeof value === 'object' &&
          Number.isFinite(value.notifiedAt) &&
          Number.isFinite(value.volume)
        ) {
          this.notifyState.set(address.toLowerCase(), {
            notifiedAt: value.notifiedAt,
            volume: value.volume,
          });
        }
      }
      this.logger.log(`loaded notified state: ${this.notifyState.size}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(`failed to load notified state: ${String(error)}`);
      }
    }
  }

  private async persistNotifiedState(): Promise<void> {
    const filePath = this.resolveStorePath();
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const payload = JSON.stringify(Object.fromEntries(this.notifyState), null, 2);
    const tmpPath = `${filePath}.tmp`;
    await fs.writeFile(tmpPath, payload, 'utf-8');
    await fs.rename(tmpPath, filePath);
  }

  private resolveStorePath(): string {
    return path.isAbsolute(this.config.notifyStorePath)
      ? this.config.notifyStorePath
      : path.resolve(process.cwd(), this.config.notifyStorePath);
  }

  private async notifyTelegram(pool: Pool): Promise<void> {
    const url = `https://api.telegram.org/bot${this.config.telegramBotToken}/sendMessage`;
    const payload = {
      chat_id: this.config.telegramChatId,
      message_thread_id: this.config.telegramMessageThreadId,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...this.buildTelegramMessage(pool),
    };

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Telegram notify failed: ${response.status} ${response.statusText} - ${body}`);
    }
  }

  private buildTelegramMessage(pool: Pool) {
    const pair = pool.tokens.map((token) => this.escapeHtml(token.symbol)).join(' / ');
    const network = pool.chain.id === 56 ? 'bsc' : pool.chain.id === 8453 ? 'base' : null;
    const chain = network === 'bsc' ? '🟡 BSC' : network === 'base' ? '🔵 Base' : pool.chain.name;
    const exchange = pool.exchange.replace(/^uniswap-v(\d+)$/i, 'Uniswap V$1');
    const link = this.buildPoolLink(pool);
    const text = [
      `🔥 <b>${pair} ｜ APR ${this.formatPercent(pool.apr)}</b>`,
      `${this.escapeHtml(chain)} · ${this.escapeHtml(exchange)}`,
      '',
      `💰 24h 手续费　<b>$${this.formatKmb(pool.earnFee)}</b>`,
      `📊 24h 交易量　<b>$${this.formatKmb(pool.volume)}</b>`,
      `💧 TVL　　　 <b>$${this.formatKmb(pool.tvl)}</b>`,
      '━━━━━━━━━━━━━━',
      pool.tokens.map((token) => this.formatToken(token, network)).join('\n\n'),
      '━━━━━━━━━━━━━━',
      link ? `🔗 <a href="${link}">Uniswap 查看资金池</a>` : this.escapeHtml(pool.address),
    ].join('\n');

    const tokens = pool.tokens
      .filter((token) => tokenAddressPattern.test(token.address))
      .map((token) => ({
        text: `📋 复制 ${token.symbol} 地址`,
        copy_text: { text: token.address },
      }));
    const actions = [
      { text: '📋 复制池子 ID', copy_text: { text: pool.address } },
      ...(link ? [{ text: '🦄 打开 Uniswap', url: link }] : []),
    ];
    return {
      text,
      reply_markup: { inline_keyboard: tokens.length ? [tokens, actions] : [actions] },
    };
  }

  private formatToken(token: PoolToken, network: string | null): string {
    const symbol = `<b>${this.escapeHtml(token.symbol)}</b>`;
    if (!tokenAddressPattern.test(token.address)) return symbol;

    const address = token.address;
    const label = `${symbol}　${address.slice(0, 8)}…${address.slice(-6)}`;
    if (!network) return label;

    // The Wallet app claims /token/* on web3.okx.com. The www route redirects in the browser.
    const path = `token/${network}/${address.toLowerCase()}`;
    const wallet = `https://web3.okx.com/${path}`;
    const web = `https://www.okx.com/zh-hans/web3/${path}`;
    return `${label}\n📱 <a href="${wallet}">OKX Wallet</a>　｜　🌐 <a href="${web}">OKX 网页</a>`;
  }

  private escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  private buildPoolLink(pool: Pool): string | null {
    if (!/^0x(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(pool.address)) return null;
    switch (pool.chain.id) {
      case 8453:
        return `https://app.uniswap.org/explore/pools/base/${pool.address}`;
        // return `https://basescan.org/address/${pool.address}`;
      case 56:
        // return `https://bscscan.com/address/${pool.address}`;
        return `https://app.uniswap.org/explore/pools/bnb/${pool.address}`;
      default:
        return null;
    }
  }

  private formatPercent(value: number): string {
    return `${this.formatFixed(value / 100)}%`;
  }

  private formatKmb(value: number): string {
    const abs = Math.abs(value);
    if (abs >= 1_000_000_000) {
      return `${this.formatFixed(value / 1_000_000_000)}B`;
    }
    if (abs >= 1_000_000) {
      return `${this.formatFixed(value / 1_000_000)}M`;
    }
    if (abs >= 1_000) {
      return `${this.formatFixed(value / 1_000)}K`;
    }
    return this.formatFixed(value);
  }

  private formatFixed(value: number): string {
    return value.toFixed(1);
  }

  private readNumber(envKey: string, fallback: number): number {
    const raw = process.env[envKey];
    if (!raw) {
      return fallback;
    }
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
  }

  private readOptionalNumber(envKey: string): number | undefined {
    const raw = process.env[envKey];
    if (!raw) {
      return undefined;
    }

    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }

  private formatError(error: unknown): string {
    if (!(error instanceof Error)) {
      return String(error);
    }

    const details = [error.stack ?? `${error.name}: ${error.message}`];
    if (error.cause instanceof Error) {
      details.push(
        `Caused by: ${error.cause.stack ?? `${error.cause.name}: ${error.cause.message}`}`,
      );
    } else if (error.cause !== undefined) {
      details.push(`Caused by: ${String(error.cause)}`);
    }

    return details.join('\n');
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
