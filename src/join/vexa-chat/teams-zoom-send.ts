/**
 * Copyright 2025-2026 Vexa.ai Inc. and the Vexa contributors.
 * Licensed under the Apache License, Version 2.0 (src/join/vexa/LICENSE).
 *
 * From Vexa-ai/vexa services/vexa-bot/core/src/services/chat.ts at 90e5c726 (v0.10.7): MeetingChatService's
 * Teams and Zoom senders (Vexa's later chat_send has none for them). Changed by uRun: methods are
 * functions taking the page and the log line sink.
 */
import type { Page } from 'playwright-core';

export async function sendTeamsChat(page: Page, text: string, log: (line: string) => void): Promise<boolean> {
  if (page.isClosed()) return false;

  try {
    // Open chat panel if not open — use Playwright locator click
    const chatBtnSelectors = [
      'button[aria-label*="Chat"]:not([disabled])',
      '#chat-button',
      'button[data-tid*="chat"]'
    ];

    const inputSelectors = [
      '[contenteditable="true"][aria-label*="message"]',
      '[contenteditable="true"][aria-label*="Message"]',
      '[contenteditable="true"][data-tid*="message"]',
      'div[role="textbox"]',
      'textarea[aria-label*="Send a message"]',
      'textarea[aria-label*="Type a new message"]'
    ];

    // Check if chat input is already visible
    let inputLocator = page.locator(inputSelectors.join(', ')).first();
    let inputVisible = await inputLocator.isVisible().catch(() => false);

    if (!inputVisible) {
      // Try to open the chat panel
      for (const sel of chatBtnSelectors) {
        const btn = page.locator(sel).first();
        if (await btn.isVisible().catch(() => false)) {
          await btn.click();
          await page.waitForTimeout(1000);
          break;
        }
      }
      // Re-check for input
      inputLocator = page.locator(inputSelectors.join(', ')).first();
      inputVisible = await inputLocator.isVisible().catch(() => false);
    }

    if (!inputVisible) {
      log('[Chat] Could not find Teams chat input after opening chat panel');
      return false;
    }

    // Use Playwright's native click + type instead of DOM manipulation
    // This triggers the framework's event handlers properly
    await inputLocator.click();
    await page.waitForTimeout(100);

    // Type using keyboard — this fires real keydown/keypress/keyup/input events
    await page.keyboard.type(text, { delay: 10 });
    await page.waitForTimeout(200);

    // Send via Enter key (most reliable for Teams)
    await page.keyboard.press('Enter');

    log(`[Chat] Sent Teams message: ${text.substring(0, 50)}`);
    return true;
  } catch (err: any) {
    log(`[Chat] Failed to send Teams message: ${err.message}`);
    return false;
  }
}

export async function sendZoomChat(page: Page, text: string, log: (line: string) => void): Promise<boolean> {
  if (page.isClosed()) return false;

  try {
    // Open chat panel if not already open
    const chatBtnSelectors = [
      'button[aria-label*="chat panel"]',
      'button[aria-label*="Chat"]',
      'button[class*="chat-btn"]',
    ];

    const inputSelectors = [
      // Verified from live DOM: TipTap ProseMirror editor inside .chat-rtf-box__editor-outer
      '.chat-rtf-box__editor-outer [contenteditable="true"]',
      '.tiptap.ProseMirror',
      // Legacy fallbacks
      '[class*="chat-box"] [contenteditable="true"]',
      '[class*="chatbox"] [contenteditable="true"]',
    ];

    // Check if chat input is already visible
    let inputLocator = page.locator(inputSelectors.join(', ')).first();
    let inputVisible = await inputLocator.isVisible().catch(() => false);

    if (!inputVisible) {
      // Try to open the chat panel
      for (const sel of chatBtnSelectors) {
        const btn = page.locator(sel).first();
        if (await btn.isVisible().catch(() => false)) {
          await btn.click();
          await page.waitForTimeout(1000);
          break;
        }
      }
      // Re-check
      inputLocator = page.locator(inputSelectors.join(', ')).first();
      inputVisible = await inputLocator.isVisible().catch(() => false);
    }

    if (!inputVisible) {
      log('[Chat] Could not find Zoom chat input after opening chat panel');
      return false;
    }

    // Click into the input and type
    await inputLocator.click();
    await page.waitForTimeout(100);
    await page.keyboard.type(text, { delay: 10 });
    await page.waitForTimeout(200);

    // Try send button first, fall back to Enter
    const sendBtnSelectors = [
      // Verified from live DOM: aria-label="send" on .chat-rtf-box__send button
      'button[aria-label="send"]',
      'button[class*="chat-rtf-box__send"]',
      'button[aria-label*="send"]',
      'button[class*="send-btn"]',
    ];
    let sent = false;
    for (const sel of sendBtnSelectors) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click();
        sent = true;
        break;
      }
    }
    if (!sent) {
      await page.keyboard.press('Enter');
    }

    log(`[Chat] Sent Zoom message: ${text.substring(0, 50)}`);
    return true;
  } catch (err: any) {
    log(`[Chat] Failed to send Zoom message: ${err.message}`);
    return false;
  }
}
