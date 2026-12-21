import { useEffect, useRef, useState } from 'react';
import { getChatSessionPage, transferChatConversation } from './api';
import type { ChatSession } from './models';

/** 管理 session 的接管命令等待与错误；服务端快照只通过 onUpdated 交还会话列表唯一状态所有者。 */
export const useConversationHandoff = (session: ChatSession, onUpdated: (session: ChatSession) => void) => {
  // pending/setPending 仅表示本实例是否正在等待切换请求。
  const [pending, setPending] = useState(false);
  // error/setError 保存此次交互失败，不把失败猜成已恢复。
  const [error, setError] = useState('');
  // controller 保存当前命令取消边界，卸载时停止等待旧会话结果。
  const controller = useRef<AbortController | null>(null);
  // generation 在切换动作开始时递增，防止截止时的旧本地查询覆盖新接管。
  const generation = useRef(0);
  useEffect(/* 在已知截止时间仅对账一次原本地分页，不轮询、不请求消息历史、不扩大范围。 */ () => {
    if (!session.handoff?.paused || !session.handoff.resume_at) return;
    // request、version 是本次截止对账的取消边界及命令代际。
    const request = new AbortController();
    const version = generation.current;
    // timer 只安排一次本地查询；会话或服务端截止变化时撤销。
    const timer = window.setTimeout(/* 到期只查询实际账号的一页本地会话。 */ async () => {
      if (controller.current) return;
      try {
        // page 是原默认分页，绝不遍历后续页或平台刷新。
        const page = await getChatSessionPage(session.account_id, undefined, { signal: request.signal }, false);
        // current 只按双键匹配，未在本页中时不猜测恢复。
        const current = page.sessions.find(/* candidate 是当前本地页的一条摘要。 */ candidate => candidate.account_id === session.account_id && candidate.chat_id === session.chat_id);
        if (!request.signal.aborted && generation.current === version) {
          if (current) onUpdated(current);
          else setError('暂停时间已到，请重新打开会话核对状态');
        }
      // failure 是单次本地核对失败；不把未知状态冒充恢复成功。
      } catch (/* failure 是本次本地核对失败，不代表门禁已恢复。 */ failure) {
        if (!request.signal.aborted && generation.current === version) setError(failure instanceof Error ? failure.message : '核对状态失败');
      }
    }, Math.max(0, session.handoff.resume_at * 1000 - Date.now()));
    return /* 撤销旧选择的截止任务，不撤销已提交的服务端切换。 */ () => { window.clearTimeout(timer); request.abort(); };
  }, [session.account_id, session.chat_id, session.handoff?.paused, session.handoff?.resume_at, session.handoff?.version, onUpdated]);
  useEffect(/* 卸载仅取消客户端等待，不能撤销服务器已经完成的切换。 */ () => () => controller.current?.abort(), []);
  /** mode 是用户明确选择；不发送聊天消息，成功只上报最新摘要。 */
  const transfer = async (mode: 'human' | 'ai'): Promise<void> => {
    if (controller.current || !session.handoff) return;
    generation.current += 1;
    // request 是此次命令独占的取消边界，ref 在等待前设置以阻止同一帧双击。
    const request = new AbortController();
    controller.current = request;
    setPending(true);
    setError('');
    try {
      // updated 是服务器确认后的真实账号会话状态，未完成时不乐观切换。
      const updated = await transferChatConversation(session.account_id, session.chat_id, mode, session.handoff.version, { signal: request.signal });
      if (!request.signal.aborted) onUpdated(updated);
    // failure 是本次命令失败；取消后的旧选择不得显示错误或改写状态。
    } catch (/* failure 是本次切换失败，不允许乐观覆盖服务器状态。 */ failure) {
      if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : '切换失败，请刷新后重试');
    } finally {
      if (!request.signal.aborted) { setPending(false); controller.current = null; }
    }
  };
  return { pending, error, transfer };
};
