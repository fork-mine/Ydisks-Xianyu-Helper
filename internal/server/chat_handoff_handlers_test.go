package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	chatapp "xianyu-go/internal/application/chat"
)

// handoffContractPort 在完整 Router 中提供不含平台能力的接管用例，授权中间件仍使用真实实现。
type handoffContractPort struct {
	// contractChatPort 保留其他聊天接口的默认契约。
	contractChatPort
	// failure 是应用层明确返回的错误，用于验证真实 handler 状态映射。
	failure error
}

// TransferConversation 返回实际 accountID/chatID 与 mode 对应的摘要，不创建发送端口。
func (p handoffContractPort) TransferConversation(_ context.Context, _ int64, accountID, chatID, mode, version string) (chatapp.Session, error) {
	if p.failure != nil {
		return chatapp.Session{}, p.failure
	}
	return chatapp.Session{AccountID: accountID, ChatID: chatID, Handoff: &chatapp.Handoff{Version: version, Paused: mode == "human", Explicit: mode == "human", Scope: "all"}}, nil
}

// TestConversationHandoffHandlerContract 验证真实注册路由、登录鉴权、两个明确操作及统一成功 DTO 符合 OpenAPI。
func TestConversationHandoffHandlerContract(t *testing.T) {
	// srv、store、cleanup 是隔离本地服务器，不启动平台账号。
	srv, _, cleanup := newTestServer(t)
	defer cleanup()
	srv.applications.chat = handoffContractPort{}
	// handler、cookie 是真实认证路由及测试会话。
	handler := srv.Router()
	// cookie 是该隔离服务器的真实认证会话。
	cookie := loginHelper(t, handler)
	// mode 分别验证转人工与交回 AI，均采用同一公开资源变更。
	for _, mode := range []string{"human", "ai"} {
		// body、request、recorder 是当前明确动作的请求与响应捕获器。
		body := `{"account_id":"example-account","chat_id":"example-chat","mode":"` + mode + `","version":"0"}`
		// request 携带当前明确操作的具名 JSON 参数。
		request := httptest.NewRequest(http.MethodPut, "/api/v1/chat/sessions/handoff", strings.NewReader(body))
		request.AddCookie(cookie)
		// recorder 捕获统一会话摘要响应。
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		assertOpenAPIExpectedStatusResponse(t, httptest.NewRequest(http.MethodPut, "/api/v1/chat/sessions/handoff", strings.NewReader(body)), recorder, http.StatusOK)
		if recorder.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("接管响应不可缓存")
		}
	}
	// unauthenticated、recorder 验证操作不能绕过登录会话或令牌授权。
	unauthenticated := httptest.NewRequest(http.MethodPut, "/api/v1/chat/sessions/handoff", strings.NewReader(`{}`))
	// recorder 捕获未认证请求的拒绝结果。
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, unauthenticated)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("未认证状态=%d", recorder.Code)
	}
	// scenario 覆盖全部应用错误分支，不修改真实认证与路由实现。
	for _, scenario := range []struct {
		// failure 是当前应用错误，status 是统一 HTTP 映射。
		failure error
		status  int
	}{{chatapp.ErrInvalidInput, 400}, {chatapp.ErrSessionForbidden, 403}, {chatapp.ErrChatSessionNotFound, 404}, {chatapp.ErrHandoffConflict, 409}, {chatapp.ErrOffline, 503}, {chatapp.ErrSessionUnavailable, 503}, {errors.New("本地读取故障"), 500}} {
		srv.applications.chat = handoffContractPort{failure: scenario.failure}
		// request、response 分别是带登录态的动作与失败信封捕获器。
		request := httptest.NewRequest(http.MethodPut, "/api/v1/chat/sessions/handoff", strings.NewReader(`{"account_id":"a","chat_id":"same","mode":"ai","version":"0"}`))
		request.AddCookie(cookie)
		// response 捕获当前错误的统一状态与非敏感文案。
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != scenario.status {
			t.Fatalf("失败映射=%d want=%d", response.Code, scenario.status)
		}
	}
}
