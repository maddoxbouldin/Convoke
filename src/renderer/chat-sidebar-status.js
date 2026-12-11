'use strict';

function chatSidebarStatus(chat, pendingApprovals) {
  if (pendingApprovals?.some(approval => approval.conversationId === chat.id)) return 'waiting_for_input';
  const lanes = Array.isArray(chat.agentChats) ? chat.agentChats : Object.values(chat.agentChats ?? {});
  const latest = [chat, ...lanes].map(lane => lane.runs?.at(-1)).filter(Boolean);
  if (latest.some(run => run.status === 'waiting_for_input')) return 'waiting_for_input';
  if (latest.some(run => run.status === 'running' && run.pendingQuestion && !run.pendingQuestion.answerPending)) return 'waiting_for_input';
  if (latest.some(run => run.status === 'running' || run.status === 'planning')) return 'running';
  const last = latest.reduce((current, run) => !current ||
    (run.finishedAt ?? run.createdAt) >= (current.finishedAt ?? current.createdAt) ? run : current, null);
  if (chat.markedUnread && last?.status !== 'failed') return 'unread';
  const lastMessage = chat.messages?.at(-1);
  if (chat.unreadCompletion && lastMessage?.role === 'assistant' && lastMessage.nativeSource &&
      (!last || lastMessage.createdAt > (last.finishedAt ?? last.createdAt))) return 'completed';
  if (last?.status === 'failed') return 'failed';
  if (last?.status !== 'completed') return '';
  const unread = chat.unreadCompletion ?? (!chat.readAt || (last.finishedAt ?? last.createdAt) > chat.readAt);
  return unread ? 'completed' : '';
}

if (typeof module !== 'undefined') module.exports = { chatSidebarStatus };
