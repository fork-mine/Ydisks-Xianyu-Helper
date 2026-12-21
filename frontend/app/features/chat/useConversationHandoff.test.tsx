// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getChatSessionPage, transferChatConversation } from './api';
import type { ChatSession } from './models';
import { useConversationHandoff } from './useConversationHandoff';

vi.mock('./api', /* 门禁用例只有本地查询和明确切换，不暴露任何发送能力。 */ () => ({ transferChatConversation: vi.fn(), getChatSessionPage: vi.fn() }));

// session 是相同 chat_id 下的第一账号会话，所有动作必须携带真实账号。
const session: ChatSession = { account_id: 'account-a', chat_id: 'same', peer_user_id: 'peer', peer_name: '示例', last_message: '', last_message_at: 0, unread_count: 0, handoff: { paused: false, explicit: false, resume_at: 0, version: '0', scope: '' } };

beforeEach(/* 每个用例重置本地 API 替身，不访问平台。 */ () => { vi.resetAllMocks(); });
afterEach(/* 清理到期测试的模拟时间。 */ () => { vi.useRealTimers(); });

test('转人工和交回只使用真实账号会话与原样版本', /* 验证两个动作的请求身份与成功上报。 */ async () => {
  // updated、onUpdated、hook 是服务端确认摘要、状态接收方和被测命令 Hook。
  const updated = { ...session, handoff: { ...session.handoff!, paused: true, explicit: true, version: 'next' } };
  // onUpdated 记录交还唯一服务器状态所有者的摘要。
  const onUpdated = vi.fn();
  vi.mocked(transferChatConversation).mockResolvedValue(updated);
  const hook = renderHook(/* 仅会话列表拥有最终状态。 */ () => useConversationHandoff(session, onUpdated));
  await act(/* 等待服务器动作确认后上报。 */ async () => { await hook.result.current.transfer('human'); });
  expect(transferChatConversation).toHaveBeenCalledWith('account-a', 'same', 'human', '0', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(onUpdated).toHaveBeenCalledWith(updated);
  await act(/* 第二个明确动作不发送或补发。 */ async () => { await hook.result.current.transfer('ai'); });
  expect(vi.mocked(transferChatConversation).mock.calls[1].slice(0, 4)).toEqual(['account-a', 'same', 'ai', '0']);
});

test('失败不乐观恢复；无状态时不发请求', /* 验证冲突及运行时不可用保持服务器事实。 */ async () => {
  // onUpdated、hook 是唯一状态更新回调与被测实例。
  const onUpdated = vi.fn();
  vi.mocked(transferChatConversation).mockRejectedValue(new Error('版本冲突'));
  const hook = renderHook(/* 初始版本只由服务器提供。 */ () => useConversationHandoff(session, onUpdated));
  await act(/* 失败必须保留状态。 */ async () => { await hook.result.current.transfer('ai'); });
  expect(hook.result.current.error).toBe('版本冲突');
  expect(onUpdated).not.toHaveBeenCalled();
  hook.unmount();
  // unavailable 是离线账号摘要，不应补造版本或门禁。
  const unavailable = renderHook(/* 缺失状态不允许发起切换。 */ () => useConversationHandoff({ ...session, handoff: undefined }, onUpdated));
  await act(/* 无运行时状态立即停止。 */ async () => { await unavailable.result.current.transfer('human'); });
  expect(transferChatConversation).toHaveBeenCalledTimes(1);
});

test('切换账号卸载后丢弃旧响应，并阻止同一帧重复点击', /* 模拟相同会话 ID 下第一账号请求晚于第二账号选择完成。 */ async () => {
  // resolve 保存故意延迟的第一账号响应，onUpdated 不应收到卸载实例的结果。
  let resolve!: (value: ChatSession) => void;
  // onUpdated 不得收到卸载旧会话的晚到结果。
  const onUpdated = vi.fn();
  vi.mocked(transferChatConversation).mockImplementation(/* 保存唯一一次服务器等待。 */ () => new Promise(/* complete 交给测试显式完成旧响应。 */ complete => { resolve = complete; }));
  // hook 是会话复合 key 对应的独立实例，切换时父页面卸载。
  const hook = renderHook(/* 实例只属于 account-a/same。 */ () => useConversationHandoff(session, onUpdated));
  act(/* 两次点击在 React 更新前也只能发一次。 */ () => { void hook.result.current.transfer('human'); void hook.result.current.transfer('human'); });
  expect(transferChatConversation).toHaveBeenCalledTimes(1);
  hook.unmount();
  await act(/* 旧响应到达后不能改变新账号或较新接管。 */ async () => { resolve(session); });
  expect(onUpdated).not.toHaveBeenCalled();
});

test('已知截止只对账一页本地会话且按账号双键选择', /* 到期不轮询、不遍历分页、不调用消息历史。 */ async () => {
  // paused、onUpdated、resumed 是即将到期的摘要与服务器最新状态。
  const paused = { ...session, handoff: { ...session.handoff!, paused: true, resume_at: Date.now() / 1000 + 0.02 } };
  // onUpdated 只接受实际账号双键的最新快照。
  const onUpdated = vi.fn();
  // resumed 是截止后服务器返回的未人工暂停状态。
  const resumed = { ...session, handoff: { ...session.handoff!, version: 'next' } };
  vi.mocked(getChatSessionPage).mockResolvedValue({ sessions: [{ ...resumed, account_id: 'account-b' }, resumed], has_more: true });
  // hook 只安排一次 deadline 回调，不更改列表分页。
  const hook = renderHook(/* 绑定真实账号和原截止快照。 */ () => useConversationHandoff(paused, onUpdated));
  await waitFor(/* 到期后只接受同一账号的响应。 */ () => expect(onUpdated).toHaveBeenCalledWith(resumed));
  expect(getChatSessionPage).toHaveBeenCalledWith('account-a', undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }), false);
  expect(getChatSessionPage).toHaveBeenCalledTimes(1);
  expect(transferChatConversation).not.toHaveBeenCalled();
  hook.unmount();
});
