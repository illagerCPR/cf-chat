import {
  COMPAT_PRESETS,
  WORKERS_AI_MODELS,
  findPreset,
  migrateWorkersAIModel,
} from "../../shared/models";
import type { ProviderKind } from "../../shared/models";
import {
  IMAGE_PRESETS,
  IMAGE_RATIOS,
  WORKERS_AI_IMAGE_MODELS,
  clampSize,
  estimateNeurons,
  findImageModel,
  findImagePreset,
  findRatio,
} from "../../shared/images";
import type { ImageProviderKind } from "../../shared/images";
import { estimatedUsage, estimatePromptTokens } from "../../shared/tokens";
import type { Usage } from "../../shared/tokens";
import { ChatError, fetchCatalog, streamChat, type Catalog, type StreamEvent } from "./api";
import {
  ImageError,
  generateImages,
  type ImageRequest,
  type ImageResponse,
} from "./image-api";
import {
  deleteImages,
  downloadImage,
  imageRecord,
  imageUrl,
  pruneImages,
  saveImage,
  saveImageBlob,
  storedImageAsInput,
} from "./image-store";
import {
  applyBackground,
  loadBackgroundImage,
  prepareBackground,
  saveBackgroundImage,
} from "./background";
import { decorateLinks, renderMarkdown } from "./markdown";
import {
  createConversation,
  createMessage,
  loadConversations,
  loadSettings,
  saveConversations,
  saveSettings,
  toApiMessages,
  type Conversation,
  type MessageImage,
  type MessageMeta,
  type MessageRecord,
  type Settings,
} from "./store";
import {
  conversationUsage,
  formatConversationUsage,
  formatUsageLine,
  usageForMessage,
} from "./usage";
import { relativeTime, shortModelName, throttle, truncateTitle } from "./util";

function must<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`缺少页面元素：${selector}`);
  return element;
}

function textButton(label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "text-btn";
  button.textContent = label;
  return button;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

interface Elements {
  sidebar: HTMLElement;
  scrim: HTMLElement;
  closeSidebar: HTMLButtonElement;
  openSidebar: HTMLButtonElement;
  newChat: HTMLButtonElement;
  conversationList: HTMLElement;
  openSettings: HTMLButtonElement;
  modelChipChat: HTMLElement;
  modelChipImage: HTMLElement;
  chatTitle: HTMLElement;
  status: HTMLElement;
  messages: HTMLElement;
  composer: HTMLFormElement;
  input: HTMLTextAreaElement;
  send: HTMLButtonElement;
  stop: HTMLButtonElement;
  usageSummary: HTMLElement;
  settingsDialog: HTMLDialogElement;
  modeSwitch: HTMLElement;
  modeChat: HTMLButtonElement;
  modeImage: HTMLButtonElement;
  imageBar: HTMLElement;
  imageRatio: HTMLSelectElement;
  imageCount: HTMLSelectElement;
  imageRefAdd: HTMLButtonElement;
  imageRefFile: HTMLInputElement;
  imageRefs: HTMLElement;
  imageHint: HTMLElement;
  composerHint: HTMLElement;
  lightbox: HTMLDialogElement;
  lightboxImage: HTMLImageElement;
  lightboxCaption: HTMLElement;
  lightboxClose: HTMLButtonElement;
}

export class App {
  private settings: Settings;
  private conversations: Conversation[] = [];
  private activeId: string | null = null;
  private controller: AbortController | null = null;
  private catalog: Catalog | null = null;
  private backgroundImage: string | null = null;
  /** Which composer mode is active; image mode sends to /api/image. */
  private mode: "chat" | "image" = "chat";
  /**
   * Reference images staged for the next image request, as ids into the image
   * store. Ids rather than bytes so a retry can reuse them after a reload.
   */
  private imageRefs: { id: string; preview: string }[] = [];

  private readonly els: Elements = {
    sidebar: must("#sidebar"),
    scrim: must("#scrim"),
    closeSidebar: must("#close-sidebar"),
    openSidebar: must("#open-sidebar"),
    newChat: must("#new-chat"),
    conversationList: must("#conversation-list"),
    openSettings: must("#open-settings"),
    modelChipChat: must("#model-chip-chat"),
    modelChipImage: must("#model-chip-image"),
    chatTitle: must("#chat-title"),
    status: must("#status"),
    messages: must("#messages"),
    composer: must("#composer"),
    input: must("#input"),
    send: must("#send"),
    stop: must("#stop"),
    usageSummary: must("#usage-summary"),
    settingsDialog: must("#settings-dialog"),
    modeSwitch: must("#mode-switch"),
    modeChat: must("#mode-chat"),
    modeImage: must("#mode-image"),
    imageBar: must("#image-bar"),
    imageRatio: must("#image-ratio"),
    imageCount: must("#image-count"),
    imageRefAdd: must("#image-ref-add"),
    imageRefFile: must("#image-ref-file"),
    imageRefs: must("#image-refs"),
    imageHint: must("#image-hint"),
    composerHint: must("#composer-hint"),
    lightbox: must("#lightbox"),
    lightboxImage: must("#lightbox-image"),
    lightboxCaption: must("#lightbox-caption"),
    lightboxClose: must("#lightbox-close"),
  };

  constructor() {
    this.settings = loadSettings().settings;
  }

  async init(): Promise<void> {
    const { settings, persisted } = loadSettings();
    this.settings = settings;

    const [conversations, catalog, background] = await Promise.all([
      loadConversations(),
      fetchCatalog(),
      loadBackgroundImage(),
    ]);
    this.conversations = conversations;
    this.catalog = catalog;
    this.backgroundImage = background;
    if (background) applyBackground(background, this.settings.backgroundDim);

    // With no saved preferences and a demo-capable server (local dev), start in
    // demo mode so the page works before a Cloudflare account exists.
    if (!persisted && catalog?.mock) {
      this.settings = { ...this.settings, provider: "mock" };
      saveSettings(this.settings);
    }

    this.bindEvents();
    this.renderSidebar();
    this.updateChrome();
    this.syncMode();

    // Image blobs outlive the messages that referenced them; drop the orphans
    // once per page load so the store does not grow forever.
    const referenced = new Set<string>();
    for (const conversation of this.conversations) {
      for (const message of conversation.messages) {
        for (const image of message.images ?? []) referenced.add(image.id);
      }
    }
    void pruneImages(referenced);

    if (this.conversations.length > 0) {
      this.selectConversation(this.conversations[0].id);
    } else {
      this.renderEmpty();
    }
  }

  // ---------------------------------------------------------------- rendering

  private renderEmpty(): void {
    const demo = this.settings.provider === "mock";
    if (this.mode === "image") {
      this.els.messages.innerHTML = `
        <section class="empty-state">
          <h2>画一张图</h2>
          <p>用中文或英文描述画面即可。默认使用 Cloudflare Workers AI 的 FLUX.2 klein 9B；想换模型或用自己的密钥，在设置里调整。图片保存在本浏览器。</p>
        </section>`;
      return;
    }
    this.els.messages.innerHTML = `
      <section class="empty-state">
        <h2>${demo ? "本地演示模式" : "开始一段对话"}</h2>
        <p>${
          demo
            ? "当前不会调用真实模型：回复由 Worker 内置的 mock 提供商逐字生成，用来验证流式渲染与页面交互。在设置里切换到 Workers AI 或自带密钥的提供商即可接入真实模型。"
            : "默认使用 Cloudflare Workers AI，无需任何密钥。想换成别的模型，先在设置里选一个提供商，填上你自己的 API Key 即可。"
        }</p>
      </section>`;
  }

  private renderSidebar(): void {
    const list = this.els.conversationList;
    list.replaceChildren();

    if (this.conversations.length === 0) {
      const empty = document.createElement("p");
      empty.className = "sidebar-empty";
      empty.textContent = "还没有对话";
      list.append(empty);
      return;
    }

    const sorted = [...this.conversations].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const conversation of sorted) {
      const item = document.createElement("div");
      item.className = "conversation-item";
      if (conversation.id === this.activeId) item.classList.add("active");

      const open = document.createElement("button");
      open.type = "button";
      open.className = "item-open";
      open.title = conversation.title;

      const title = document.createElement("span");
      title.className = "title";
      title.textContent = conversation.title;

      const stamp = document.createElement("span");
      stamp.className = "stamp";
      stamp.textContent = relativeTime(conversation.updatedAt);

      open.append(title, stamp);
      open.addEventListener("click", () => this.selectConversation(conversation.id));

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "delete";
      remove.title = "删除对话";
      remove.setAttribute("aria-label", "删除对话");
      remove.innerHTML =
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V5h6v2M18 7l-1 13H7L6 7"/></svg>';
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        void this.deleteConversation(conversation.id);
      });

      item.append(open, remove);
      list.append(item);
    }

  }

  private buildThinkingBlock(reasoning: string, streaming: boolean): HTMLDetailsElement {
    const details = document.createElement("details");
    details.className = "thinking";
    details.open = streaming;

    const summary = document.createElement("summary");
    const label = document.createElement("span");
    label.className = "thinking-label";
    label.textContent = streaming ? "思考中…" : "思考过程";
    const count = document.createElement("span");
    count.className = "thinking-count";
    count.textContent = reasoning ? `${reasoning.length} 字` : "";
    summary.append(label, count);

    const text = document.createElement("div");
    text.className = "thinking-text";
    text.textContent = reasoning;
    details.append(summary, text);
    return details;
  }

  private buildImageGallery(images: MessageImage[], prompt: string): HTMLElement {
    const gallery = document.createElement("div");
    gallery.className = "gallery";
    if (images.length === 1) gallery.classList.add("single");

    for (const image of images) {
      const figure = document.createElement("figure");
      figure.className = "shot";

      const frame = document.createElement("div");
      frame.className = "shot-frame";
      frame.style.aspectRatio = `${image.width || 1} / ${image.height || 1}`;

      const placeholder = document.createElement("div");
      placeholder.className = "shot-loading";
      placeholder.textContent = "载入中…";
      frame.append(placeholder);

      const img = document.createElement("img");
      img.alt = prompt.slice(0, 120);
      img.loading = "lazy";
      img.decoding = "async";
      void imageUrl(image.id).then((url) => {
        if (!url) {
          placeholder.textContent = "图片已丢失";
          return;
        }
        img.src = url;
        placeholder.remove();
        frame.append(img);
      });

      img.addEventListener("click", () => this.openLightbox(img.src, prompt));

      const actions = document.createElement("div");
      actions.className = "shot-actions";

      const download = textButton("下载");
      download.addEventListener("click", () => {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        void downloadImage(image.id, `cf-chat-${stamp}.webp`);
      });

      const copy = textButton("复制");
      copy.addEventListener("click", () => {
        void this.copyImage(image.id).then((result) => {
          copy.textContent =
            result === "ok" ? "已复制" : result === "unsupported" ? "浏览器不支持" : "复制失败";
          window.setTimeout(() => {
            copy.textContent = "复制";
          }, 1600);
        });
      });

      actions.append(download, copy);

      // Only the FLUX.2 family takes references, so the button is hidden rather
      // than shown-and-rejected on the other models.
      if (this.maxInputImages() > 0) {
        const reference = textButton("作参考图");
        reference.title = "把这张图作为下一张的参考图";
        reference.addEventListener("click", () => void this.useAsReference(image.id));
        actions.append(reference);
      }

      figure.append(frame, actions);
      gallery.append(figure);
    }

    return gallery;
  }

  /**
   * Puts one stored image on the clipboard as PNG.
   *
   * The bytes are read straight from IndexedDB instead of fetching the object
   * URL: the page's CSP sets `connect-src 'self'`, which refuses `fetch()` of a
   * `blob:` URL and made every copy fail with no visible reason.
   *
   * The blob is resolved inside a promise handed to ClipboardItem rather than
   * being awaited first, so `write()` still runs inside the click's user
   * activation window even when encoding a large image takes a while.
   */
  private async copyImage(id: string): Promise<"ok" | "unsupported" | "failed"> {
    // Distinguishing this from a plain failure matters: on a browser without
    // async image clipboard support the user should reach for 下载 instead of
    // retrying.
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      return "unsupported";
    }

    const png = (async (): Promise<Blob> => {
      const record = await imageRecord(id);
      if (!record?.blob) throw new Error("image_missing");
      // Only PNG is universally accepted by the async clipboard API.
      if (record.blob.type === "image/png") return record.blob;
      const converted = await this.toPng(record.blob);
      if (!converted) throw new Error("convert_failed");
      return converted;
    })();
    // Both the clipboard write and this handler observe `png`; without one of
    // them a failed conversion would surface as an unhandled rejection.
    void png.catch(() => {});

    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      return "ok";
    } catch (error) {
      console.warn("[cf-chat] 复制图片失败", error);
      return "failed";
    }
  }

  private async toPng(blob: Blob): Promise<Blob | null> {
    try {
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      return await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((result) => resolve(result), "image/png");
      });
    } catch {
      return null;
    }
  }

  private openLightbox(src: string, caption: string): void {
    if (!src) return;
    this.els.lightboxImage.src = src;
    this.els.lightboxCaption.textContent = caption;
    if (typeof this.els.lightbox.showModal === "function") this.els.lightbox.showModal();
    else this.els.lightbox.setAttribute("open", "");
  }

  /**
   * Removes the retry button from every message.
   *
   * Only the newest reply may offer "重新生成 / 重新画". Appending a new reply
   * leaves the previous one's button in the DOM, so it has to be cleared
   * explicitly before the new node is added.
   */
  private clearRetryButtons(): void {
    for (const button of this.els.messages.querySelectorAll<HTMLElement>("[data-retry]")) {
      button.remove();
    }
  }

  private buildMessage(record: MessageRecord, isLast = false, usage?: Usage): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = `msg ${record.role}`;
    wrap.dataset.id = record.id;
    if (record.error) wrap.classList.add("error");

    if (record.role === "assistant") {
      const avatar = document.createElement("div");
      avatar.className = "avatar";
      avatar.textContent = "AI";
      wrap.append(avatar);
    }

    const body = document.createElement("div");
    body.className = "body";

    if (record.role === "assistant") {
      if (this.settings.showReasoning && record.reasoning?.trim()) {
        body.append(this.buildThinkingBlock(record.reasoning, false));
      }

      if (record.images?.length) {
        body.append(this.buildImageGallery(record.images, record.imagePrompt ?? ""));
      }

      if (record.content.trim() || !record.images?.length) {
        const prose = document.createElement("div");
        prose.className = "prose";
        prose.innerHTML = renderMarkdown(record.content);
        decorateLinks(prose);
        body.append(prose);
      }

      if (record.error) {
        const note = document.createElement("p");
        note.className = "error-note";
        note.textContent = record.error;
        body.append(note);
      }

      if (record.meta?.model) {
        const meta = document.createElement("div");
        meta.className = "meta";
        const parts = [shortModelName(record.meta.model)];
        if (record.meta.fallback) parts.push("默认模型不可用，已自动降级");
        if (record.meta.reason === "stopped") parts.push("已停止");
        meta.textContent = parts.join(" · ");
        body.append(meta);
      }

      if (this.settings.showUsage && usage) {
        const line = document.createElement("p");
        line.className = "usage";
        line.textContent = formatUsageLine(usage);
        line.title = usage.estimated
          ? "按字符估算，不是模型返回的精确计数"
          : "由提供商返回的精确用量（输入为这一轮发给模型的全部内容）";
        body.append(line);
      }

      if (record.content.trim() || record.images?.length || isLast) {
        const actions = document.createElement("div");
        actions.className = "actions";

        if (record.content.trim()) {
          const copy = textButton("复制");
          copy.addEventListener("click", () => {
            void navigator.clipboard.writeText(record.content).then(() => {
              copy.textContent = "已复制";
              window.setTimeout(() => {
                copy.textContent = "复制";
              }, 1200);
            });
          });
          actions.append(copy);
        }

        if (isLast) {
          const retry = textButton(record.images?.length ? "重新画" : "重新生成");
          retry.dataset.retry = "1";
          retry.addEventListener("click", () => void this.regenerate());
          actions.append(retry);
        }

        if (actions.childElementCount > 0) body.append(actions);
      }
    } else {
      body.textContent = record.content;
    }

    wrap.append(body);
    return wrap;
  }

  private renderConversation(conversation: Conversation): void {
    this.els.messages.replaceChildren();

    if (conversation.messages.length === 0) {
      this.renderEmpty();
      return;
    }

    conversation.messages.forEach((message, index) => {
      const isLast = index === conversation.messages.length - 1;
      const usage = usageForMessage(
        message,
        conversation.messages.slice(0, index),
        this.settings.systemPrompt,
      );
      this.els.messages.append(
        this.buildMessage(message, isLast && message.role === "assistant", usage),
      );
    });
    this.scrollToBottom(true);
  }

  private updateChrome(): void {
    const conversation = this.activeConversation();
    this.els.chatTitle.textContent = conversation?.title ?? "新对话";
    this.updateUsageSummary();

    // Both models stay on screen, as plain readouts. Switching lives on the
    // mode switch above the composer; a second, clickable copy down here just
    // looked like a toggle that did not need to exist.
    this.setModelLine(this.els.modelChipChat, this.chatModelLabel());
    this.setModelLine(this.els.modelChipImage, this.imageModelLabel());
  }

  private setModelLine(line: HTMLElement, label: string): void {
    const name = line.querySelector<HTMLElement>(".chip-name");
    if (name) name.textContent = label;
    const kind = line.querySelector<HTMLElement>(".chip-kind")?.textContent ?? "";
    line.title = `${kind}模型：${label}`;
  }

  private chatModelLabel(): string {
    if (this.settings.provider === "mock") return "演示模式";
    if (this.settings.provider === "workers-ai") {
      const model =
        this.settings.workersModel || this.catalog?.workersAI.defaultModel || "Workers AI";
      return shortModelName(model);
    }
    const preset = findPreset(this.settings.presetId);
    const model = this.compatModel();
    return preset ? `${preset.label} · ${shortModelName(model)}` : shortModelName(model);
  }

  // ------------------------------------------------------------------- images

  /** The Workers AI image model this session would use, or undefined. */
  private imageModel() {
    const id = this.settings.imageModel || this.catalog?.images.defaultModel || "";
    return findImageModel(id) ?? WORKERS_AI_IMAGE_MODELS[0];
  }

  private imageModelLabel(): string {
    if (this.settings.imageProvider === "mock") return "演示模式";
    if (this.settings.imageProvider === "openai-compatible") {
      const preset = findImagePreset(this.settings.imagePresetId);
      const model = this.imageCompatModel();
      return preset ? `${preset.label} · ${shortModelName(model)}` : shortModelName(model);
    }
    return shortModelName(this.imageModel().id);
  }

  private imageCompatModel(): string {
    const typed = this.settings.imageCompatModel.trim();
    if (typed) return typed;
    return findImagePreset(this.settings.imagePresetId)?.models[0] ?? "";
  }

  private imageKey(): string | undefined {
    if (this.settings.imageProvider !== "openai-compatible") return undefined;
    const key = this.settings.keys[this.settings.imagePresetId]?.trim();
    return key || undefined;
  }

  /** Refreshes the ratio/count bar and the cost hint under the composer. */
  private syncMode(): void {
    const image = this.mode === "image";
    this.els.modeChat.classList.toggle("active", !image);
    this.els.modeImage.classList.toggle("active", image);
    this.els.modeChat.setAttribute("aria-selected", String(!image));
    this.els.modeImage.setAttribute("aria-selected", String(image));
    this.els.imageBar.hidden = !image;
    this.els.input.placeholder = image ? "描述你想要的画面…" : "问点什么…";
    this.els.composerHint.textContent = image
      ? "Enter 生成 · Shift + Enter 换行 · 图片保存在本浏览器"
      : "Enter 发送 · Shift + Enter 换行 · 对话保存在本浏览器";

    if (image) {
      this.els.imageRatio.value = this.settings.imageRatio;
      this.els.imageCount.value = String(this.settings.imageCount);
      this.els.imageHint.textContent = this.imageCostHint();

      // Reference images only exist on the FLUX.2 family; disable the control
      // instead of letting the user pick files that would be rejected.
      const supportsRefs = this.maxInputImages() > 0;
      this.els.imageRefAdd.disabled = !supportsRefs;
      this.els.imageRefAdd.title = supportsRefs
        ? "上传参考图，让模型照着改"
        : "当前模型不支持参考图，请换用 FLUX.2 系列";
      if (!supportsRefs) this.clearReferences();
    } else {
      this.els.imageHint.textContent = "";
    }

    // Runs on both branches so the sidebar readout stays in step with the mode
    // and with settings changed while the panel was open.
    this.updateChrome();
  }

  private imageCostHint(): string {
    if (this.settings.imageProvider === "mock") return "演示模式，不消耗额度";
    if (this.settings.imageProvider === "openai-compatible") {
      const preset = findImagePreset(this.settings.imagePresetId);
      return preset ? `${this.settings.imageCount} 张 · 按张计费` : "";
    }

    const spec = this.imageModel();
    const ratio = findRatio(this.settings.imageRatio);
    const { width, height } = clampSize(spec, ratio);
    const steps = this.settings.imageSteps || spec.steps?.default || 1;
    const neurons = estimateNeurons(spec, width, height, steps) * this.settings.imageCount;
    const size = spec.sizeControl ? `${width}×${height}` : "固定尺寸";
    return `${size} · 约 ${Math.round(neurons).toLocaleString("zh-CN")} neurons（免费额度 10,000/天）`;
  }

  // -------------------------------------------------------- reference images

  /** How many reference images the active model accepts; 0 means none. */
  private maxInputImages(): number {
    // The demo provider draws the references into its placeholder card, so the
    // whole upload path stays testable without a Cloudflare account.
    if (this.settings.imageProvider === "mock") return 4;
    if (this.settings.imageProvider !== "workers-ai") return 0;
    return this.imageModel().maxInputImages ?? 0;
  }

  private async addReferenceFiles(files: FileList | File[]): Promise<void> {
    const limit = this.maxInputImages();
    if (limit === 0) {
      this.showStatus("当前模型不支持参考图，请换用 FLUX.2 系列。", true);
      return;
    }

    for (const file of Array.from(files)) {
      if (this.imageRefs.length >= limit) {
        this.showStatus(`最多 ${limit} 张参考图。`, true);
        break;
      }
      if (!file.type.startsWith("image/")) continue;
      try {
        // Stored like any other picture so a retry can find it again by id.
        const stored = await saveImageBlob(file);
        const preview = await imageUrl(stored.id);
        if (!preview) continue;
        this.imageRefs.push({ id: stored.id, preview });
      } catch {
        this.showStatus("这张图读不出来，换一张试试。", true);
      }
    }
    this.renderReferenceStrip();
  }

  /** Stages an already-generated picture as the next request's reference. */
  private async useAsReference(id: string): Promise<void> {
    const limit = this.maxInputImages();
    if (limit === 0) {
      this.showStatus("当前模型不支持参考图，请换用 FLUX.2 系列。", true);
      return;
    }
    if (this.imageRefs.length >= limit) {
      this.showStatus(`最多 ${limit} 张参考图。`, true);
      return;
    }
    if (this.imageRefs.some((reference) => reference.id === id)) {
      this.showStatus("这张已经是参考图了。");
      return;
    }
    const preview = await imageUrl(id);
    if (!preview) {
      this.showStatus("这张图已经找不到了。", true);
      return;
    }
    this.imageRefs.push({ id, preview });
    this.renderReferenceStrip();
    this.setMode("image");
    this.showStatus("已加入参考图，接着描述你想怎么改。");
  }

  private renderReferenceStrip(): void {
    const strip = this.els.imageRefs;
    strip.replaceChildren();
    strip.hidden = this.imageRefs.length === 0;

    this.imageRefs.forEach((reference, index) => {
      const item = document.createElement("figure");
      item.className = "ref-thumb";

      const img = document.createElement("img");
      img.src = reference.preview;
      img.alt = `参考图 ${index + 1}`;

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "ref-remove";
      remove.setAttribute("aria-label", `移除参考图 ${index + 1}`);
      remove.innerHTML =
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>';
      remove.addEventListener("click", () => {
        this.imageRefs.splice(index, 1);
        this.renderReferenceStrip();
      });

      item.append(img, remove);
      strip.append(item);
    });

    // The model names references by index, so the order is worth showing.
    if (this.imageRefs.length > 0) {
      const note = document.createElement("span");
      note.className = "ref-note";
      note.textContent = `参考图 ${this.imageRefs.length} 张 · 提示词里可用「图 1」指代`;
      strip.append(note);
    }
  }

  private clearReferences(): void {
    if (this.imageRefs.length === 0) return;
    this.imageRefs = [];
    this.renderReferenceStrip();
  }

  private setMode(mode: "chat" | "image"): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.syncMode();
    const conversation = this.activeConversation();
    if (conversation && conversation.messages.length > 0) this.renderConversation(conversation);
    else this.renderEmpty();
    this.els.input.focus();
  }

  private buildImageRequest(prompt: string): ImageRequest {
    const shared = {
      prompt,
      negativePrompt: this.settings.imageNegativePrompt.trim() || undefined,
      ratio: this.settings.imageRatio,
      count: this.settings.imageCount,
    };

    if (this.settings.imageProvider === "mock") {
      return { ...shared, provider: "mock" as const };
    }
    if (this.settings.imageProvider === "openai-compatible") {
      if (this.settings.imagePresetId === "custom") {
        return {
          ...shared,
          provider: "openai-compatible" as const,
          presetId: "custom",
          baseUrl: this.settings.imageCustomBaseUrl.trim(),
          model: this.imageCompatModel(),
        };
      }
      return {
        ...shared,
        provider: "openai-compatible" as const,
        presetId: this.settings.imagePresetId,
        model: this.imageCompatModel(),
      };
    }
    return {
      ...shared,
      provider: "workers-ai" as const,
      model: this.imageModel().id,
      steps: this.settings.imageSteps || undefined,
      guidance: this.settings.imageGuidance || undefined,
    };
  }

  /**
   * Resolves reference ids into bytes for the request body.
   *
   * Takes the ids explicitly rather than reading the staging strip: the strip is
   * cleared before the request goes out, so reading it here would silently drop
   * every reference.
   */
  private async resolveReferences(
    ids: string[],
  ): Promise<{ base64: string; mimeType: string }[]> {
    const resolved: { base64: string; mimeType: string }[] = [];
    for (const id of ids) {
      const converted = await storedImageAsInput(id);
      if (converted) resolved.push(converted);
    }
    return resolved;
  }

  private updateUsageSummary(): void {
    const element = this.els.usageSummary;
    const stats = this.settings.showUsage
      ? conversationUsage(this.activeConversation(), this.settings.systemPrompt)
      : null;

    if (!stats) {
      element.hidden = true;
      element.textContent = "";
      element.removeAttribute("title");
      return;
    }

    element.hidden = false;
    element.textContent = formatConversationUsage(stats);
    element.title = [
      `输入合计 ${stats.promptTokens} · 输出合计 ${stats.completionTokens}`,
      `本轮输入 ${stats.contextTokens}`,
      "每轮都会重新携带历史，所以累计大于本轮输入；≈ 表示全部按字符估算，含估算表示部分数字是估算",
    ].join(" · ");
  }

  // ------------------------------------------------------------------- state

  private activeConversation(): Conversation | undefined {
    return this.conversations.find((conversation) => conversation.id === this.activeId);
  }

  private ensureConversation(): Conversation {
    const existing = this.activeConversation();
    if (existing) return existing;

    const conversation = createConversation();
    this.conversations.unshift(conversation);
    this.activeId = conversation.id;
    return conversation;
  }

  private compatModel(): string {
    const typed = this.settings.compatModel.trim();
    if (typed) return typed;
    const preset = findPreset(this.settings.presetId);
    return preset?.models[0] ?? "";
  }

  private currentKey(): string | undefined {
    if (this.settings.provider !== "openai-compatible") return undefined;
    const key = this.settings.keys[this.settings.presetId]?.trim();
    return key || undefined;
  }

  private selectConversation(id: string): void {
    if (this.controller) this.stop();
    this.activeId = id;
    const conversation = this.activeConversation();
    if (!conversation) return;
    this.renderConversation(conversation);
    this.renderSidebar();
    this.updateChrome();
    this.toggleSidebar(false);
  }

  private startNewConversation(): void {
    if (this.controller) this.stop();
    this.activeId = null;
    this.renderEmpty();
    this.renderSidebar();
    this.updateChrome();
    this.toggleSidebar(false);
    this.els.input.focus();
  }

  private async deleteConversation(id: string): Promise<void> {
    const removed = this.conversations.find((conversation) => conversation.id === id);
    const orphaned: string[] = [];
    for (const message of removed?.messages ?? []) {
      for (const image of message.images ?? []) orphaned.push(image.id);
    }

    this.conversations = this.conversations.filter((conversation) => conversation.id !== id);
    if (this.activeId === id) {
      this.activeId = null;
      this.renderEmpty();
    }
    this.renderSidebar();
    this.updateChrome();
    await saveConversations(this.conversations);
    void deleteImages(orphaned);
  }

  // ------------------------------------------------------------------ sending

  private async send(): Promise<void> {
    if (this.controller) return;
    const text = this.els.input.value.trim();
    if (!text) return;

    if (this.mode === "image") {
      await this.sendImage(text);
      return;
    }

    if (this.settings.provider === "openai-compatible" && !this.currentKey() && !this.catalog?.serverKey) {
      this.openSettings("这个提供商需要 API Key，先填一个再发消息。");
      return;
    }
    if (this.settings.provider === "openai-compatible" && this.settings.presetId === "custom") {
      if (!this.settings.customBaseUrl.trim()) {
        this.openSettings("自定义提供商需要先填写 Base URL。");
        return;
      }
    }

    this.els.input.value = "";
    this.resizeInput();

    const conversation = this.ensureConversation();
    const userMessage = createMessage("user", text);
    conversation.messages.push(userMessage);
    if (conversation.messages.filter((message) => message.role === "user").length === 1) {
      conversation.title = truncateTitle(text);
    }
    conversation.updatedAt = Date.now();

    this.els.messages.querySelector(".empty-state")?.remove();
    this.clearRetryButtons();
    this.els.messages.append(this.buildMessage(userMessage));
    this.renderSidebar();
    this.updateChrome();
    this.scrollToBottom(true);

    await this.requestAssistant(conversation);
  }

  private async requestAssistant(conversation: Conversation): Promise<void> {
    const assistant = createMessage("assistant", "");
    conversation.messages.push(assistant);

    this.clearRetryButtons();
    const node = this.buildMessage(assistant, true);
    this.els.messages.append(node);
    this.scrollToBottom(true);

    const body = node.querySelector<HTMLElement>(".body");
    const prose = node.querySelector<HTMLElement>(".prose");
    const controller = new AbortController();
    this.controller = controller;
    this.setStreaming(true);

    let buffer = "";
    let reasoning = "";
    let thinking: HTMLDetailsElement | null = null;
    let thinkingText: HTMLElement | null = null;
    let thinkingLabel: HTMLElement | null = null;
    let thinkingCount: HTMLElement | null = null;
    let meta: MessageMeta | undefined;
    let usage: Usage | undefined;
    let stopped = false;

    const flush = throttle(() => {
      if (!prose) return;
      prose.innerHTML = renderMarkdown(buffer);
      decorateLinks(prose);
      this.scrollToBottom();
    }, 70);

    const flushReasoning = throttle(() => {
      if (!thinkingText) return;
      thinkingText.textContent = reasoning;
      if (thinkingCount) thinkingCount.textContent = `${reasoning.length} 字`;
      this.scrollToBottom();
    }, 80);

    const ensureThinking = (): void => {
      if (!this.settings.showReasoning || thinking || !body || !prose) return;
      thinking = this.buildThinkingBlock("", true);
      thinkingText = thinking.querySelector<HTMLElement>(".thinking-text");
      thinkingLabel = thinking.querySelector<HTMLElement>(".thinking-label");
      thinkingCount = thinking.querySelector<HTMLElement>(".thinking-count");
      body.insertBefore(thinking, prose);
    };

    const clearStream = (): void => {
      buffer = "";
      reasoning = "";
      if (prose) prose.innerHTML = "";
      thinking?.remove();
      thinking = null;
      thinkingText = null;
      thinkingLabel = null;
      thinkingCount = null;
      meta = undefined;
      usage = undefined;
    };

    const request = this.buildRequest(conversation, assistant);

    try {
      for await (const event of streamChat(
        request,
        this.currentKey(),
        controller.signal,
      )) {
        this.handleEvent(event, {
          onReasoning: (text) => {
            const first = !reasoning;
            reasoning += text;
            ensureThinking();
            flushReasoning();
            if (first) this.showStatus("正在思考…");
          },
          onDelta: (text) => {
            const first = !buffer;
            if (first && thinking?.open) {
              thinking.open = false;
              if (thinkingLabel) thinkingLabel.textContent = "思考过程";
            }
            buffer += text;
            if (prose) prose.classList.add("cursor");
            flush();
            if (first) this.showStatus("正在生成…");
          },
          onReset: () => {
            clearStream();
            if (prose) prose.classList.remove("cursor");
          },
          onMeta: (data) => {
            meta = { model: String(data.model ?? ""), provider: String(data.provider ?? "") };
            if (data.fallback) meta.fallback = true;
          },
          onUsage: (value) => {
            usage = value;
          },
          onError: (message) => {
            throw new ChatError(message);
          },
        });
      }
    } catch (error) {
      if (isAbortError(error)) {
        stopped = true;
      } else if (error instanceof ChatError) {
        assistant.error = error.message;
        if (error.status === 401) this.openSettings(error.message);
        this.showStatus(error.message, true);
      } else if (error instanceof Error) {
        assistant.error = error.message;
        this.showStatus(error.message, true);
      } else {
        assistant.error = "请求失败。";
      }
    } finally {
      assistant.content = buffer;
      if (reasoning.trim()) assistant.reasoning = reasoning;
      if (meta) assistant.meta = meta;
      if (!usage && (buffer || reasoning)) {
        // Interrupted or errored stream: the Worker only reports usage for a
        // finished turn, so estimate from what actually arrived.
        usage = estimatedUsage(estimatePromptTokens(request.messages), buffer + reasoning);
      }
      if (usage) assistant.usage = usage;
      if (stopped) {
        assistant.meta = { ...(meta ?? { model: "", provider: "" }), reason: "stopped" } as MessageMeta;
        if (!assistant.content.trim()) assistant.error = "已停止生成。";
      }

      this.controller = null;
      this.setStreaming(false);
      conversation.updatedAt = Date.now();
      conversation.messages = conversation.messages.map((message) =>
        message.id === assistant.id ? assistant : message,
      );
      await saveConversations(this.conversations);
      this.renderSidebar();
      this.updateChrome();

      const fresh = this.buildMessage(assistant, true, assistant.usage);
      node.replaceWith(fresh);
      this.scrollToBottom();
    }
  }

  // ------------------------------------------------------------------ images

  private async sendImage(prompt: string): Promise<void> {
    if (this.settings.imageProvider === "openai-compatible") {
      if (!this.imageKey() && !this.catalog?.images.serverKey) {
        this.openSettings("这个图像提供商需要 API Key，先填一个再画图。");
        return;
      }
      if (this.settings.imagePresetId === "custom" && !this.settings.imageCustomBaseUrl.trim()) {
        this.openSettings("自定义图像提供商需要先填写 Base URL。");
        return;
      }
    }

    this.els.input.value = "";
    this.resizeInput();

    const conversation = this.ensureConversation();
    const userMessage = createMessage("user", prompt);
    conversation.messages.push(userMessage);
    if (conversation.messages.filter((message) => message.role === "user").length === 1) {
      conversation.title = truncateTitle(prompt);
    }
    conversation.updatedAt = Date.now();

    this.els.messages.querySelector(".empty-state")?.remove();
    this.clearRetryButtons();
    this.els.messages.append(this.buildMessage(userMessage));
    this.renderSidebar();
    this.updateChrome();
    this.scrollToBottom(true);

    // Snapshot the staged references, then clear the strip: they belong to this
    // request now, and the next one starts from a clean slate.
    const referenceIds = this.imageRefs.map((reference) => reference.id);
    this.clearReferences();

    await this.requestImages(conversation, prompt, referenceIds);
  }

  private async requestImages(
    conversation: Conversation,
    prompt: string,
    referenceIds: string[] = [],
  ): Promise<void> {
    const assistant = createMessage("assistant", "");
    assistant.imagePrompt = prompt;
    assistant.imageRatio = this.settings.imageRatio;
    if (referenceIds.length > 0) assistant.imageRefs = referenceIds;
    conversation.messages.push(assistant);

    this.clearRetryButtons();
    const node = this.buildMessage(assistant, true);
    this.els.messages.append(node);
    this.scrollToBottom(true);

    const controller = new AbortController();
    this.controller = controller;
    this.setStreaming(true);
    this.showStatus("正在画图…");

    let meta: MessageMeta | undefined;
    let images: MessageImage[] = [];
    let error: string | undefined;

    try {
      const request = this.buildImageRequest(prompt);
      const references = await this.resolveReferences(referenceIds);
      if (references.length > 0) request.inputImages = references;

      const response: ImageResponse = await generateImages(
        request,
        this.imageKey(),
        controller.signal,
      );

      // Store every picture before touching the DOM, so a storage failure is
      // reported as a failed request rather than a half-rendered gallery.
      const saved: MessageImage[] = [];
      for (const image of response.images) {
        const stored = await saveImage(image.base64, image.mimeType);
        saved.push({
          id: stored.id,
          width: stored.width || image.width,
          height: stored.height || image.height,
          bytes: stored.bytes,
        });
      }
      images = saved;
      meta = {
        model: response.meta.model,
        provider: response.meta.provider,
      };
    } catch (caught) {
      if (isAbortError(caught)) {
        error = "已取消。";
      } else if (caught instanceof ImageError) {
        error = caught.message;
        if (caught.status === 401) this.openSettings(caught.message);
        this.showStatus(caught.message, true);
      } else if (caught instanceof Error) {
        error = caught.message;
        this.showStatus(caught.message, true);
      } else {
        error = "画图失败。";
      }
    } finally {
      assistant.images = images;
      if (meta) assistant.meta = meta;
      if (error) assistant.error = error;

      this.controller = null;
      this.setStreaming(false);
      conversation.updatedAt = Date.now();
      conversation.messages = conversation.messages.map((message) =>
        message.id === assistant.id ? assistant : message,
      );
      await saveConversations(this.conversations);
      this.renderSidebar();
      this.updateChrome();

      const fresh = this.buildMessage(assistant, true);
      node.replaceWith(fresh);
      this.scrollToBottom();
    }
  }

  private handleEvent(
    event: StreamEvent,
    handlers: {
      onDelta: (text: string) => void;
      onReasoning: (text: string) => void;
      onReset: () => void;
      onMeta: (data: Record<string, unknown>) => void;
      onUsage: (usage: Usage) => void;
      onError: (message: string) => void;
    },
  ): void {
    switch (event.type) {
      case "delta":
        handlers.onDelta(event.text);
        break;
      case "reasoning":
        handlers.onReasoning(event.text);
        break;
      case "reset":
        handlers.onReset();
        break;
      case "meta":
        handlers.onMeta(event.data);
        break;
      case "usage":
        handlers.onUsage(event.usage);
        break;
      case "error":
        handlers.onError(event.message);
        break;
    }
  }

  private buildRequest(conversation: Conversation, _assistant: MessageRecord) {
    const messages = toApiMessages(conversation.messages, this.settings.systemPrompt);
    const shared = {
      messages,
      temperature: this.settings.temperature,
      maxTokens: this.settings.maxTokens,
      thinking: this.settings.thinking,
    };

    if (this.settings.provider === "workers-ai") {
      return {
        ...shared,
        provider: "workers-ai" as const,
        model: this.settings.workersModel || undefined,
      };
    }
    if (this.settings.provider === "mock") {
      return { ...shared, provider: "mock" as const };
    }
    if (this.settings.presetId === "custom") {
      return {
        ...shared,
        provider: "openai-compatible" as const,
        presetId: "custom",
        baseUrl: this.settings.customBaseUrl.trim(),
        model: this.compatModel(),
      };
    }
    return {
      ...shared,
      provider: "openai-compatible" as const,
      presetId: this.settings.presetId,
      model: this.compatModel(),
    };
  }

  private async regenerate(): Promise<void> {
    if (this.controller) return;
    const conversation = this.activeConversation();
    if (!conversation) return;

    const last = conversation.messages[conversation.messages.length - 1];
    if (!last || last.role !== "assistant") return;

    // An image reply is retried with the prompt that produced it, not with the
    // chat pipeline; the ratio is restored so the framing stays the same.
    const imagePrompt = last.imagePrompt;
    const imageRatio = last.imageRatio;
    const imageRefs = last.imageRefs ?? [];
    const staleIds = (last.images ?? []).map((image) => image.id);

    conversation.messages.pop();
    this.renderConversation(conversation);

    if (imagePrompt) {
      if (imageRatio) this.settings = { ...this.settings, imageRatio };
      // The references are still in the store, so a retry reproduces the same
      // request instead of silently dropping back to text-to-image.
      this.imageRefs = [];
      for (const id of imageRefs) {
        const preview = await imageUrl(id);
        if (preview) this.imageRefs.push({ id, preview });
      }
      this.renderReferenceStrip();
      await this.requestImages(conversation, imagePrompt, imageRefs);
      this.clearReferences();
      void deleteImages(staleIds);
      return;
    }

    await this.requestAssistant(conversation);
  }

  private stop(): void {
    this.controller?.abort();
    this.controller = null;
    this.setStreaming(false);
  }

  private setStreaming(streaming: boolean): void {
    this.els.send.disabled = streaming;
    this.els.stop.hidden = !streaming;
    if (streaming) {
      this.showStatus("正在生成…");
    } else if (!this.els.status.classList.contains("error")) {
      this.els.status.textContent = "";
    }
  }

  private showStatus(message: string, isError = false): void {
    this.els.status.textContent = message;
    this.els.status.classList.toggle("error", isError);
    if (isError) {
      window.setTimeout(() => {
        if (this.els.status.textContent === message) {
          this.els.status.textContent = "";
          this.els.status.classList.remove("error");
        }
      }, 8000);
    }
  }

  private scrollToBottom(force = false): void {
    const element = this.els.messages;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (force || distance < 160) element.scrollTop = element.scrollHeight;
  }

  private resizeInput(): void {
    const input = this.els.input;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
  }

  private toggleSidebar(open: boolean): void {
    this.els.sidebar.classList.toggle("open", open);
    this.els.scrim.classList.toggle("show", open);
  }

  private bindEvents(): void {
    this.els.newChat.addEventListener("click", () => this.startNewConversation());
    this.els.openSettings.addEventListener("click", () => this.openSettings());
    this.els.openSidebar.addEventListener("click", () => this.toggleSidebar(true));
    this.els.closeSidebar.addEventListener("click", () => this.toggleSidebar(false));
    this.els.scrim.addEventListener("click", () => this.toggleSidebar(false));
    this.els.stop.addEventListener("click", () => this.stop());

    this.els.modeChat.addEventListener("click", () => this.setMode("chat"));
    this.els.modeImage.addEventListener("click", () => this.setMode("image"));

    this.els.imageRatio.replaceChildren(
      ...IMAGE_RATIOS.map((ratio) => {
        const option = document.createElement("option");
        option.value = ratio.id;
        option.textContent = ratio.label;
        return option;
      }),
    );
    this.els.imageRatio.addEventListener("change", () => {
      this.settings = { ...this.settings, imageRatio: this.els.imageRatio.value };
      saveSettings(this.settings);
      this.els.imageHint.textContent = this.imageCostHint();
    });
    this.els.imageCount.addEventListener("change", () => {
      const count = Number(this.els.imageCount.value);
      this.settings = {
        ...this.settings,
        imageCount: Number.isFinite(count) ? Math.min(4, Math.max(1, count)) : 1,
      };
      saveSettings(this.settings);
      this.els.imageHint.textContent = this.imageCostHint();
    });

    this.els.imageRefAdd.addEventListener("click", () => this.els.imageRefFile.click());
    this.els.imageRefFile.addEventListener("change", () => {
      const files = this.els.imageRefFile.files;
      if (files && files.length > 0) void this.addReferenceFiles(files);
      // Reset so picking the same file twice still fires a change event.
      this.els.imageRefFile.value = "";
    });

    this.els.lightboxClose.addEventListener("click", () => this.els.lightbox.close());
    this.els.lightbox.addEventListener("click", (event) => {
      // Clicking the backdrop (not the picture) closes the viewer.
      if (event.target === this.els.lightbox) this.els.lightbox.close();
    });

    this.els.composer.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.send();
    });

    this.els.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.send();
      }
    });
    this.els.input.addEventListener("input", () => this.resizeInput());
  }

  // ----------------------------------------------------------------- settings

  private openSettings(notice?: string): void {
    const dialog = this.els.settingsDialog;
    const presetOptions = COMPAT_PRESETS.map(
      (preset) => `<option value="${preset.id}">${preset.label}</option>`,
    ).join("");
    const workersHint = this.catalog?.workersAI.defaultModel ?? "@cf/qwen/qwen3.8-27b";
    const fallback = this.catalog?.workersAI.fallbackModel;
    const providerOptions = [
      `<option value="workers-ai">Workers AI（内置，无需密钥）</option>`,
      `<option value="openai-compatible">OpenAI 兼容提供商（自带密钥）</option>`,
      this.catalog?.mock ? `<option value="mock">演示模式（本地 mock）</option>` : "",
    ].join("");

    dialog.innerHTML = `
      <form class="settings-form" id="settings-form">
        <div class="settings-head">
          <h2>设置</h2>
          <button type="button" class="icon-btn" data-close aria-label="关闭">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </div>
        <div class="settings-body">
          ${notice ? `<div class="notice">${notice}</div>` : ""}
          <div class="field">
            <label for="set-provider">提供商</label>
            <select id="set-provider">${providerOptions}</select>
          </div>

          <div class="field" data-section="workers">
            <label for="set-workers-model">模型</label>
            <input id="set-workers-model" type="text" list="workers-models" placeholder="${workersHint}" />
            <datalist id="workers-models">
              ${WORKERS_AI_MODELS.map((model) => `<option value="${model.id}">${model.label}</option>`).join("")}
            </datalist>
            <p class="hint">留空使用服务端默认模型（当前 ${workersHint}）。${
              fallback ? `调用失败会自动降级到 ${fallback}。` : ""
            }</p>
          </div>

          <div class="field" data-section="compat">
            <label for="set-preset">服务商</label>
            <select id="set-preset">${presetOptions}<option value="custom">自定义（OpenAI 兼容）</option></select>
          </div>

          <div class="field" data-section="compat">
            <label for="set-key">API Key</label>
            <input id="set-key" type="password" autocomplete="off" spellcheck="false" placeholder="sk-…" />
            <p class="hint" id="key-hint">只保存在本浏览器，请求时经 Worker 转发，服务端不做存储。</p>
          </div>

          <div class="field" data-section="compat">
            <label for="set-model">模型名称</label>
            <input id="set-model" type="text" list="compat-models" spellcheck="false" />
            <datalist id="compat-models"></datalist>
          </div>

          <div class="field" data-section="compat" id="baseurl-field">
            <label for="set-baseurl">Base URL</label>
            <input id="set-baseurl" type="text" spellcheck="false" placeholder="https://example.com/v1" />
            <p class="hint">必须是 https 公网地址，且兼容 /chat/completions 接口。</p>
          </div>

          <div class="field-row">
            <div class="field">
              <label for="set-temp">温度</label>
              <div class="range-row">
                <input id="set-temp" type="range" min="0" max="2" step="0.1" />
                <output id="temp-value"></output>
              </div>
            </div>
            <div class="field">
              <label for="set-tokens">最大回复 tokens</label>
              <input id="set-tokens" type="number" min="64" max="8192" step="64" />
              <p class="hint">思考内容也计入这里；开启思考建议 4096 以上。</p>
            </div>
          </div>

          <div class="field-row">
            <div class="field">
              <label for="set-thinking">思考模式</label>
              <select id="set-thinking">
                <option value="auto">自动（跟随模型）</option>
                <option value="on">开启</option>
                <option value="off">关闭</option>
              </select>
            </div>
            <div class="field">
              <label>思考过程</label>
              <label class="check-row">
                <input id="set-show-reasoning" type="checkbox" />
                <span>在回复上方显示</span>
              </label>
            </div>
          </div>

          <div class="field">
            <label>Token 用量</label>
            <label class="check-row">
              <input id="set-show-usage" type="checkbox" />
              <span>显示每条回复与整个对话的 token 数</span>
            </label>
            <p class="hint">提供商返回用量时显示精确值；拿不到时按字符估算，数字前会标 ≈。</p>
          </div>

          <div class="field">
            <label for="set-bg-file">背景图片</label>
            <div class="file-row">
              <input id="set-bg-file" type="file" accept="image/*" />
              <button type="button" class="text-btn" id="set-bg-remove">移除</button>
            </div>
            <img id="set-bg-preview" class="bg-preview" alt="背景预览" hidden />
            <div class="range-row">
              <span class="hint">遮罩</span>
              <input id="set-bg-dim" type="range" min="0" max="90" step="5" />
              <output id="bg-dim-value"></output>
            </div>
            <p class="hint" id="bg-hint">数值越高图片越淡；图片只保存在本浏览器，上传时自动压缩。</p>
          </div>

          <div class="field">
            <label for="set-system">系统提示词</label>
            <textarea id="set-system" placeholder="可选。例如：你是一个简洁的中文助手，回答尽量短。"></textarea>
          </div>

          <h3 class="settings-section">画图</h3>

          <div class="field">
            <label for="set-image-provider">图像提供商</label>
            <select id="set-image-provider">
              <option value="workers-ai">Workers AI（内置，无需密钥）</option>
              <option value="openai-compatible">OpenAI 兼容图像接口（自带密钥）</option>
              ${this.catalog?.mock ? `<option value="mock">演示模式（本地占位图）</option>` : ""}
            </select>
          </div>

          <div class="field" data-image-section="workers">
            <label for="set-image-model">图像模型</label>
            <select id="set-image-model">
              ${WORKERS_AI_IMAGE_MODELS.map(
                (model) => `<option value="${model.id}">${model.label}</option>`,
              ).join("")}
            </select>
            <p class="hint" id="image-model-hint"></p>
          </div>

          <div class="field" data-image-section="compat">
            <label for="set-image-preset">服务商</label>
            <select id="set-image-preset">
              ${IMAGE_PRESETS.map(
                (preset) => `<option value="${preset.id}">${preset.label}</option>`,
              ).join("")}
              <option value="custom">自定义（OpenAI 兼容）</option>
            </select>
            <p class="hint" id="image-preset-hint"></p>
          </div>

          <div class="field" data-image-section="compat">
            <label for="set-image-key">图像 API Key</label>
            <input id="set-image-key" type="password" autocomplete="off" spellcheck="false" placeholder="sk-…" />
            <p class="hint" id="image-key-hint">只保存在本浏览器，请求时经 Worker 转发，服务端不做存储。</p>
          </div>

          <div class="field" data-image-section="compat">
            <label for="set-image-compat-model">图像模型名称</label>
            <input id="set-image-compat-model" type="text" list="image-compat-models" spellcheck="false" />
            <datalist id="image-compat-models"></datalist>
          </div>

          <div class="field" data-image-section="compat" id="image-baseurl-field">
            <label for="set-image-baseurl">图像 Base URL</label>
            <input id="set-image-baseurl" type="text" spellcheck="false" placeholder="https://example.com/v1" />
            <p class="hint">必须是 https 公网地址，且兼容 /images/generations 接口。</p>
          </div>

          <div class="field-row" data-image-section="workers">
            <div class="field">
              <label for="set-image-steps">推理步数</label>
              <input id="set-image-steps" type="number" min="0" max="50" step="1" />
              <p class="hint">留 0 使用模型默认值。</p>
            </div>
            <div class="field">
              <label for="set-image-guidance">引导强度</label>
              <input id="set-image-guidance" type="number" min="0" max="10" step="0.5" />
              <p class="hint">越高越贴合提示词，留 0 用默认值。</p>
            </div>
          </div>

          <div class="field">
            <label for="set-image-negative">负面提示词</label>
            <input id="set-image-negative" type="text" placeholder="可选。例如：模糊、多余的手指" />
            <p class="hint">仅部分模型支持（Leonardo 系列与 OpenAI 兼容接口）。</p>
          </div>
        </div>
        <div class="settings-foot">
          <span class="note">对话、图片与密钥均保存在浏览器本地</span>
          <button type="submit" class="primary-btn">保存</button>
        </div>
      </form>`;

    const form = dialog.querySelector<HTMLFormElement>("#settings-form");
    const providerSelect = dialog.querySelector<HTMLSelectElement>("#set-provider");
    const workersInput = dialog.querySelector<HTMLInputElement>("#set-workers-model");
    const presetSelect = dialog.querySelector<HTMLSelectElement>("#set-preset");
    const keyInput = dialog.querySelector<HTMLInputElement>("#set-key");
    const modelInput = dialog.querySelector<HTMLInputElement>("#set-model");
    const modelList = dialog.querySelector<HTMLDataListElement>("#compat-models");
    const baseUrlInput = dialog.querySelector<HTMLInputElement>("#set-baseurl");
    const baseUrlField = dialog.querySelector<HTMLElement>("#baseurl-field");
    const keyHint = dialog.querySelector<HTMLElement>("#key-hint");
    const tempInput = dialog.querySelector<HTMLInputElement>("#set-temp");
    const tempValue = dialog.querySelector<HTMLOutputElement>("#temp-value");
    const tokensInput = dialog.querySelector<HTMLInputElement>("#set-tokens");
    const thinkingSelect = dialog.querySelector<HTMLSelectElement>("#set-thinking");
    const showReasoningInput = dialog.querySelector<HTMLInputElement>("#set-show-reasoning");
    const showUsageInput = dialog.querySelector<HTMLInputElement>("#set-show-usage");
    const bgFile = dialog.querySelector<HTMLInputElement>("#set-bg-file");
    const bgRemove = dialog.querySelector<HTMLButtonElement>("#set-bg-remove");
    const bgPreview = dialog.querySelector<HTMLImageElement>("#set-bg-preview");
    const bgDimInput = dialog.querySelector<HTMLInputElement>("#set-bg-dim");
    const bgDimValue = dialog.querySelector<HTMLOutputElement>("#bg-dim-value");
    const bgHint = dialog.querySelector<HTMLElement>("#bg-hint");
    const systemInput = dialog.querySelector<HTMLTextAreaElement>("#set-system");
    const imageProviderSelect = dialog.querySelector<HTMLSelectElement>("#set-image-provider");
    const imageModelSelect = dialog.querySelector<HTMLSelectElement>("#set-image-model");
    const imageModelHint = dialog.querySelector<HTMLElement>("#image-model-hint");
    const imagePresetSelect = dialog.querySelector<HTMLSelectElement>("#set-image-preset");
    const imagePresetHint = dialog.querySelector<HTMLElement>("#image-preset-hint");
    const imageKeyInput = dialog.querySelector<HTMLInputElement>("#set-image-key");
    const imageKeyHint = dialog.querySelector<HTMLElement>("#image-key-hint");
    const imageCompatModelInput = dialog.querySelector<HTMLInputElement>("#set-image-compat-model");
    const imageCompatModelList = dialog.querySelector<HTMLDataListElement>("#image-compat-models");
    const imageBaseUrlInput = dialog.querySelector<HTMLInputElement>("#set-image-baseurl");
    const imageBaseUrlField = dialog.querySelector<HTMLElement>("#image-baseurl-field");
    const imageStepsInput = dialog.querySelector<HTMLInputElement>("#set-image-steps");
    const imageGuidanceInput = dialog.querySelector<HTMLInputElement>("#set-image-guidance");
    const imageNegativeInput = dialog.querySelector<HTMLInputElement>("#set-image-negative");
    const closeButton = dialog.querySelector<HTMLButtonElement>("[data-close]");

    if (
      !form ||
      !providerSelect ||
      !workersInput ||
      !presetSelect ||
      !keyInput ||
      !modelInput ||
      !modelList ||
      !baseUrlInput ||
      !baseUrlField ||
      !keyHint ||
      !tempInput ||
      !tempValue ||
      !tokensInput ||
      !thinkingSelect ||
      !showReasoningInput ||
      !showUsageInput ||
      !bgFile ||
      !bgRemove ||
      !bgPreview ||
      !bgDimInput ||
      !bgDimValue ||
      !bgHint ||
      !systemInput ||
      !imageProviderSelect ||
      !imageModelSelect ||
      !imageModelHint ||
      !imagePresetSelect ||
      !imagePresetHint ||
      !imageKeyInput ||
      !imageKeyHint ||
      !imageCompatModelInput ||
      !imageCompatModelList ||
      !imageBaseUrlInput ||
      !imageBaseUrlField ||
      !imageStepsInput ||
      !imageGuidanceInput ||
      !imageNegativeInput ||
      !closeButton
    ) {
      return;
    }

    const preset = findPreset(this.settings.presetId);

    providerSelect.value = this.settings.provider;
    workersInput.value = this.settings.workersModel;
    presetSelect.value = this.settings.presetId;
    keyInput.value = this.settings.keys[this.settings.presetId] ?? "";
    modelInput.value = this.settings.compatModel || preset?.models[0] || "";
    baseUrlInput.value = this.settings.customBaseUrl;
    tempInput.value = String(this.settings.temperature);
    tempValue.textContent = this.settings.temperature.toFixed(1);
    tokensInput.value = String(this.settings.maxTokens);
    thinkingSelect.value = this.settings.thinking;
    showReasoningInput.checked = this.settings.showReasoning;
    showUsageInput.checked = this.settings.showUsage;
    bgDimInput.value = String(this.settings.backgroundDim);
    bgDimValue.textContent = `${this.settings.backgroundDim}%`;
    if (this.backgroundImage) {
      bgPreview.src = this.backgroundImage;
      bgPreview.hidden = false;
    }
    systemInput.value = this.settings.systemPrompt;

    imageProviderSelect.value = this.settings.imageProvider;
    imageModelSelect.value = this.settings.imageModel || this.catalog?.images.defaultModel || WORKERS_AI_IMAGE_MODELS[0].id;
    imagePresetSelect.value = this.settings.imagePresetId;
    imageKeyInput.value = this.settings.keys[this.settings.imagePresetId] ?? "";
    imageCompatModelInput.value = this.settings.imageCompatModel;
    imageBaseUrlInput.value = this.settings.imageCustomBaseUrl;
    imageStepsInput.value = String(this.settings.imageSteps);
    imageGuidanceInput.value = String(this.settings.imageGuidance);
    imageNegativeInput.value = this.settings.imageNegativePrompt;

    /** undefined = unchanged, null = remove the current image. */
    let pendingBackground: string | null | undefined;

    const syncSections = (): void => {
      const provider = providerSelect.value as ProviderKind;
      const section = provider === "workers-ai" ? "workers" : provider === "mock" ? "none" : "compat";
      for (const field of dialog.querySelectorAll<HTMLElement>("[data-section]")) {
        field.hidden = field.dataset.section !== section;
      }
      baseUrlField.hidden = presetSelect.value !== "custom";
    };

    const syncImageSections = (): void => {
      const provider = imageProviderSelect.value as ImageProviderKind;
      const section =
        provider === "workers-ai" ? "workers" : provider === "mock" ? "none" : "compat";
      for (const field of dialog.querySelectorAll<HTMLElement>("[data-image-section]")) {
        field.hidden = field.dataset.imageSection !== section;
      }
      imageBaseUrlField.hidden = imagePresetSelect.value !== "custom";

      const spec = findImageModel(imageModelSelect.value);
      imageModelHint.textContent = spec
        ? `${spec.note}${spec.sizeControl ? "" : "（该模型不接受宽高参数）"}`
        : "";
    };

    const syncImagePreset = (): void => {
      const current = findImagePreset(imagePresetSelect.value);
      const models = current?.models ?? [];
      imageCompatModelList.replaceChildren(
        ...models.map((model) => {
          const option = document.createElement("option");
          option.value = model;
          return option;
        }),
      );
      imageKeyInput.value = this.settings.keys[imagePresetSelect.value] ?? "";
      imageCompatModelInput.value = models[0] ?? "";
      imageCompatModelInput.placeholder = models[0] ?? "模型名称";
      imagePresetHint.textContent = current?.note ?? "自定义接口需兼容 /images/generations。";

      if (current?.keyUrl) {
        imageKeyHint.innerHTML = `只保存在本浏览器。还没有密钥？<a href="${current.keyUrl}" target="_blank" rel="noopener noreferrer">去 ${current.label} 申请</a>。`;
      } else {
        imageKeyHint.textContent = "只保存在本浏览器，请求时经 Worker 转发，服务端不做存储。";
      }
      syncImageSections();
    };

    const syncPreset = (): void => {
      const current = findPreset(presetSelect.value);
      const models = current?.models ?? [];
      modelList.replaceChildren(
        ...models.map((model) => {
          const option = document.createElement("option");
          option.value = model;
          return option;
        }),
      );
      keyInput.value = this.settings.keys[presetSelect.value] ?? "";
      modelInput.value = models[0] ?? "";
      modelInput.placeholder = models[0] ?? "模型名称";

      if (current?.keyUrl) {
        keyHint.innerHTML = `只保存在本浏览器。还没有密钥？<a href="${current.keyUrl}" target="_blank" rel="noopener noreferrer">去 ${current.label} 申请</a>。`;
      } else {
        keyHint.textContent = "只保存在本浏览器，请求时经 Worker 转发，服务端不做存储。";
      }
      syncSections();
    };

    providerSelect.addEventListener("change", syncSections);
    presetSelect.addEventListener("change", syncPreset);
    imageProviderSelect.addEventListener("change", syncImageSections);
    imageModelSelect.addEventListener("change", syncImageSections);
    imagePresetSelect.addEventListener("change", syncImagePreset);
    tempInput.addEventListener("input", () => {
      tempValue.textContent = Number(tempInput.value).toFixed(1);
    });
    bgDimInput.addEventListener("input", () => {
      bgDimValue.textContent = `${bgDimInput.value}%`;
    });
    bgFile.addEventListener("change", () => {
      const file = bgFile.files?.[0];
      if (!file) return;
      bgHint.textContent = "正在处理图片…";
      void prepareBackground(file)
        .then((dataUrl) => {
          pendingBackground = dataUrl;
          bgPreview.src = dataUrl;
          bgPreview.hidden = false;
          bgHint.textContent = "已选择新图片，保存后生效。";
        })
        .catch((error: unknown) => {
          bgHint.textContent = error instanceof Error ? error.message : "图片处理失败。";
        });
    });
    bgRemove.addEventListener("click", () => {
      pendingBackground = null;
      bgPreview.hidden = true;
      bgPreview.removeAttribute("src");
      bgHint.textContent = "保存后移除背景。";
    });
    closeButton.addEventListener("click", () => dialog.close());

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void (async () => {
        const keys = { ...this.settings.keys };
        const typedKey = keyInput.value.trim();
        if (typedKey) keys[presetSelect.value] = typedKey;
        else delete keys[presetSelect.value];

        const typedImageKey = imageKeyInput.value.trim();
        if (typedImageKey) keys[imagePresetSelect.value] = typedImageKey;
        else delete keys[imagePresetSelect.value];

        const temperature = Number(tempInput.value);
        const maxTokens = Number(tokensInput.value);
        const dim = Number(bgDimInput.value);
        const thinkingValue = thinkingSelect.value;
        const imageSteps = Number(imageStepsInput.value);
        const imageGuidance = Number(imageGuidanceInput.value);

        if (pendingBackground !== undefined) {
          try {
            await saveBackgroundImage(pendingBackground);
            this.backgroundImage = pendingBackground;
          } catch {
            bgHint.textContent = "背景保存失败，可能是浏览器存储已满。";
            return;
          }
        }

        this.settings = {
          ...this.settings,
          provider: providerSelect.value as ProviderKind,
          workersModel: migrateWorkersAIModel(workersInput.value.trim()),
          presetId: presetSelect.value,
          compatModel: modelInput.value.trim(),
          customBaseUrl: baseUrlInput.value.trim(),
          keys,
          temperature: Number.isFinite(temperature) ? Math.min(2, Math.max(0, temperature)) : 0.7,
          maxTokens: Number.isFinite(maxTokens) ? Math.min(8192, Math.max(64, maxTokens)) : 4096,
          thinking:
            thinkingValue === "on" || thinkingValue === "off" ? thinkingValue : "auto",
          showReasoning: showReasoningInput.checked,
          showUsage: showUsageInput.checked,
          backgroundDim: Number.isFinite(dim) ? Math.min(90, Math.max(0, dim)) : 75,
          systemPrompt: systemInput.value,

          imageProvider: imageProviderSelect.value as ImageProviderKind,
          imageModel: imageModelSelect.value,
          imagePresetId: imagePresetSelect.value,
          imageCompatModel: imageCompatModelInput.value.trim(),
          imageCustomBaseUrl: imageBaseUrlInput.value.trim(),
          imageSteps: Number.isFinite(imageSteps) ? Math.min(50, Math.max(0, imageSteps)) : 0,
          imageGuidance: Number.isFinite(imageGuidance)
            ? Math.min(10, Math.max(0, imageGuidance))
            : 0,
          imageNegativePrompt: imageNegativeInput.value,
        };
        saveSettings(this.settings);
        applyBackground(this.backgroundImage, this.settings.backgroundDim);
        dialog.close();
        this.syncMode();
        this.updateChrome();

        const conversation = this.activeConversation();
        if (conversation && !this.controller) this.renderConversation(conversation);
        else this.renderEmptyIfEmpty();
      })();
    });

    syncPreset();
    syncSections();
    syncImagePreset();
    syncImageSections();

    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }

  private renderEmptyIfEmpty(): void {
    const conversation = this.activeConversation();
    if (!conversation || conversation.messages.length === 0) this.renderEmpty();
  }
}
