# Codex용 super-token-saver

[English](./README-CODEX.md) · [한국어](./README-CODEX.ko.md) · [日本語](./README-CODEX.ja.md) · [简体中文](./README-CODEX.zh-Hans.md)

> 지난 세션이 스프린트 도중 예산이 바닥났다. 그 세션이 배운 모든 것은 여전히 디스크에 남아 있다 — 어떤 도구도 대신 읽어주지 않는 파일 안에.

Codex 는 모든 세션을 `~/.codex/sessions/` 에 기록한다. Claude Code 는 `~/.claude/projects/` 에 기록한다. 어느 쪽도 상대방의 기록을 읽지 않는다. 되돌아가는 보통의 방법 — 모델에게 무슨 일이 있었는지 요약해 달라고 하는 것 — 은 지시 한 줄 입력하기도 전에 컨텍스트 윈도우 전체를 써버린다.

**이 플러그인은 그 대신 전사(transcript)를 직접 읽는다.** `/s-continue` 는 두 도구 중 어느 쪽 세션이든 JSONL 을 직접 파싱해 복원한다 — 요약 호출도, 토큰 소모도 없다. 복원된 모든 턴에는 원본 rollout 의 정확한 줄을 가리키는 `L{n}` 마커가 붙어, 잘린 내용의 전체 텍스트를 그 자리에서 꺼내올 수 있다.

## 제공 스킬

| 스킬 | 이럴 때 쓴다 |
|---|---|
| `s-continue` | 이전 Claude Code **또는** Codex 세션을 복원한다 — 목록에서 고르거나, 바로 마지막 세션으로 간다. |
| `s-compact` | 클리어하기 전에 인계 기록을 남긴다 — 전사에는 남지 않는 것들: 서브에이전트가 찾아낸 것, 도구 출력의 수치, 폐기한 접근법. |
| `usage-view` | Codex 사용량이 어디로 갔는지 본다 — rollout에서 만든, AI 분석이 담긴 인터랙티브 HTML 대시보드. |
| `report-limit` | Codex 사용 한도 데이터를 공유한다 — Codex가 보고하는 한도 창마다 그 안에서 쓴 토큰과 짝지어, 미리 채워진 GitHub Discussion으로 보낸다. |

인계 기록은 도구별이 아니라 프로젝트별로 저장된다. Codex 에서 스프린트를 마치고 Claude Code 에서 이어받아도, 그 파일은 이미 거기 있다. 반대로 돌아와도 마찬가지다. 두 도구의 기록을 함께 복원하는 플러그인은 이것뿐이라, 한쪽 예산이 바닥나면 다른 쪽에서 그 자리부터 이어 가면 된다.

## Codex 에 적합한 이유

- **Codex 압축은 무시하지 않고 이해한다.** auto-compact 가 걸린 rollout 은 압축 이전 내용 — 모델의 머릿속에 더 이상 없는 부분 — 에서 복원되고, 이미 아는 내용을 다시 읽지 않는다.
- **서브에이전트 rollout 은 걸러진다.** Codex에서는 생성된 서브에이전트가 부모의 `session_id` 를 그대로 물려받아, 파일 세 개가 같은 id 를 주장할 수 있다. 세션은 `payload.id` 로 식별되며, 목록에는 실제로 직접 입력한 세션만 뜬다.
- **목표 제어 프롬프트가 사용자 지시로 둔갑하지 않는다.** `<codex_internal_context source="goal">` 은 기계가 주입한 것이다. 복원된 컨텍스트에는 남지만, 사용자가 작성한 턴으로는 세지 않는다.
- **파서 하나로 두 도구를 모두 처리한다.** Codex rollout 은 Claude Code 가 쓰는 형태로 다시 써지고, 입력 한 줄이 출력 한 줄이 되므로 같은 코드 경로가 양쪽을 서비스하면서도 줄 번호는 여전히 원본 파일을 정확히 가리킨다.
- **호스트별 훅을 분리한다.** Codex에는 Codex 전용 세션 지침과 압축 복원만 주입하며, Claude Code의 프롬프트 캐시·상태줄·Git 컨텍스트 훅은 실행하지 않는다.
- **설치 단계가 없다.** Node 만 있으면 된다 — npm 의존성도, 빌드도 없다.

실측: 12MB, 1,540줄짜리 실제 Codex 세션의 전처리에 0.13초가 걸린다.

## 설치

```
codex plugin marketplace add ww-w-ai/marketplace
codex plugin add super-token-saver@ww-w-ai
```

확인 및 업그레이드:

```
codex plugin list
codex plugin marketplace upgrade ww-w-ai
```

## 사용

```
/s-continue           이 프로젝트의 두 도구 세션을 모두 나열하고, 복원할 것을 고른다
/s-continue last      가장 최근 세션을 복원한다
/s-continue codex     목록을 Codex 세션으로 제한한다
/s-continue codex : rust migration      주제와 일치하는 턴을 전체 복원한다
/s-compact            다음 사람을 위한 인계 기록을 남긴다
/usage-view           지난 한 달 사용량 대시보드
/usage-view last 7 days
/report-limit          최근 7일간의 한도 창을 제보한다
/report-limit blocked  100%에 도달한 창만 보낸다
```

## 사용량 대시보드

`/usage-view`는 Codex 자체 수치로 Claude Code와 같은 대시보드를 만든다. Codex 구독은 토큰이 아니라 구매한 크레딧으로 청구되므로, 달러 청구액이 아니라 토큰과 그 크레딧 환산값을 함께 보여준다. 캘린더는 5시간을 가정하는 대신 Codex가 보고하는 요율 한도 윈도우를 따른다.

- **로그인 계정마다 탭 하나.** Codex CLI 0.157 이상은 각 rollout에 로그인 계정을 기록한다. 계정이 두 개 이상 기록돼 있으면 각각 자기 탭을 갖고, 토큰 합계로 라벨이 붙는다. 계정은 짧은 단방향 해시로 저장되며, id 자체는 저장하지 않는다.
- **호출마다 한 번만 집계.** 포크는 부모의 이력을 복사하지 않고 가리키기만 하고, 부모의 누적치는 자신의 서브에이전트를 빼므로 어느 것도 두 번 합산되지 않는다. Codex의 토큰 카운터가 재시작된 뒤의 호출도 집계된다.
- **크기와 무관한 rollout.** rollout을 한 줄씩 읽으므로, 수백 메가바이트짜리 파일도 대시보드나 `/s-continue`를 멈추지 않는다.

## 압축 뒤에는 시키지 않아도 되살린다

플러그인은 Codex 가 압축하기 조금 전에 백그라운드에서 요약을 써 둔다. 압축 시점은 그 세션의 설정,
프로필, 프로젝트, 모델에서 읽는다. 압축이 끝나면 모델은 그 요약과, 요약 뒤에 오간 모든 내용을 도구 결과까지
원문 그대로 받아 이어서 일한다. 자율 실행처럼 요약 뒤에 사용자가 입력한 것이 없으면 마지막 다섯 번의
문답이 작업 내용 앞에 놓인다. 요약을 쓰는 중에 압축이 시작되면 Codex 는 요약이 끝날 때까지 기다린다.

Codex 가 직접 쓴 요약도 함께 남는다. 사용자의 최근 메시지는 Codex 가 스스로 보관하므로 두 번 넣지 않는다.
세션의 전체 기록은 디스크에 남고, 모델에게 찾아볼 위치를 알려 준다.

`/s-continue` 는 사용자의 메시지와 모델의 답변을 글자 하나 바꾸지 않고 되살리고, 도구 호출은 뺀다.
한 번에 복원하는 양은 약 100K 토큰이다. 대화가 그보다 길면 오래된 메시지는 앞부분만 남고, 더
오래된 메시지는 빠진다. 각 메시지의 원문은 `L{n}` 으로 찾을 수 있다.

`~/.codex` 가 아닌 다른 곳에 Codex 상태를 두었다면 `CODEX_HOME` 이 반영된다.

스킬 이름은 두 호스트에서 동일하므로, 한쪽에서 익힌 명령이 다른 쪽에서도 그대로 통한다.

## 이 플러그인이 하지 않는 것

`setup-statusline` 은 여전히 Claude Code 전용이다 — Codex 에는 이미 자체 상태줄이 있고 `config.toml` 의 `status_line` 으로 설정한다.

## 라이선스

Apache-2.0. [LICENSE](./LICENSE)를 참고.

## Antigravity · 3.10.2

공개 예시는 가상 데이터입니다. Claude Code와 Codex의 기록을 다루는 4개 스킬을 제공합니다. Antigravity 자체 전사나 자동 훅은 지원하지 않습니다.

[Antigravity ZIP](https://github.com/ww-w-ai/super-token-saver/releases/download/v3.10.2/super-token-saver-antigravity.zip) · [Install and verify](https://github.com/ww-w-ai/marketplace#antigravity)
