# Codex용 super-token-saver

[English](./README-CODEX.md) · [한국어](./README-CODEX.ko.md) · [日本語](./README-CODEX.ja.md) · [简体中文](./README-CODEX.zh-Hans.md)

> 지난 세션이 스프린트 도중 예산이 바닥났다. 그 세션이 배운 모든 것은 여전히 디스크에 남아 있다 — 어떤 도구도 대신 읽어주지 않는 파일 안에.

현재 계정에서 이 프로젝트를 먼저 찾고 기본 폴더와 추가 폴더, 신·구 vmux 계정 폴더도 확인합니다. 같은 폴더는 한 번만 읽습니다. 마지막 인계 기록에 작성 세션 ID가 있으면 백그라운드에서 실행한 세션도 목록에 표시합니다.

`CLAUDE_CONFIG_DIR` · `CODEX_HOME` · `SUPER_TOKEN_SAVER_CONFIG_DIRS`

`/s-continue` · 요약을 따로 요청하지 않습니다. 불러온 글은 컨텍스트를 차지합니다. `L{n}`

## 제공 스킬

| 스킬 | 이럴 때 쓴다 |
|---|---|
| `s-continue` | 이전 Claude Code **또는** Codex 세션을 복원한다 — 목록에서 고르거나, 바로 마지막 세션으로 간다. |
| `s-compact` | 클리어하기 전에 인계 기록을 남긴다 — 전사에는 남지 않는 것들: 서브에이전트가 찾아낸 것, 도구 출력의 수치, 폐기한 접근법. |
| `usage-view` | Codex 사용량이 어디로 갔는지 본다 — rollout에서 만든, AI 분석이 담긴 인터랙티브 HTML 대시보드. |
| `report-limit` | Codex 사용 한도 데이터를 공유한다 — Codex가 보고하는 한도 창마다 그 안에서 쓴 토큰과 짝지어, 미리 채워진 GitHub Discussion으로 보낸다. |

`/s-compact` → `/s-continue last`

이전 인계 기록과 대화, 중요한 도구 결과를 합칩니다. 인계 기록을 저장하는 절차는 할 일에서 뺍니다.

## Codex 에 적합한 이유

- `/s-continue last`는 현재 세션에서 마지막으로 컴팩트된 구간 또는 이전 세션의 끝 구간을 불러옵니다. 구간이나 시작 시각을 직접 고를 수 있습니다. 내 메시지가 5개보다 적으면 부족한 만큼만 앞 구간에서 가져옵니다. 선택한 구간과 작성 세션이 일치하는 인수인계만 읽습니다.
- 하위 에이전트 기록은 제외합니다. 세션은 `payload.id`로 구분합니다.
- 구간의 압축 결과와 내 메시지 전문을 가져옵니다. 내 메시지 사이의 첫 답변과 마지막 답변은 그대로 두고, 중간 답변은 빈 줄을 빼고 세 줄 이상이면 전문을 남깁니다. · 앞 구간 첫 부분 **200 / 100** · `L{n}`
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

Claude Code와 Codex는 각자의 압축 한도에 가까워지면 같은 규칙으로 요약을 준비한다. 지난 압축 이후의 대화를 유지합니다. 사용자 메시지가 5개 미만일 때만 5개를 채울 만큼 이전 대화를 발췌합니다. 요약에 포함되지 않은 메시지와 도구 결과는 그대로 남고, 준비된 요약은 한 번 사용한다.

**Codex는 자체 압축이 끝날 때까지 멈출 수 있다.** 플러그인은 백그라운드 요약을 기다리지 않는다. 요약이 늦으면 복원한 대화와 다음 요약 요청에 마지막으로 완성한 요약과 원문을 찾는 방법을 넣는다.

Codex 자체 요약도 남는다. 준비된 요약이 없으면 자체 요약과 최근 5%의 원문, 이전 대화 기록을 사용한다. 전체 세션 기록은 디스크에 남는다.

`/s-continue last` · `/s-continue codex` · `/s-continue 1 --span 2`

`/s-continue last --span 2,4` · `/s-continue last --since 09:30`

`~/.codex` 가 아닌 다른 곳에 Codex 상태를 두었다면 `CODEX_HOME` 이 반영된다.

스킬 이름은 두 호스트에서 동일하므로, 한쪽에서 익힌 명령이 다른 쪽에서도 그대로 통한다.

## 이 플러그인이 하지 않는 것

`setup-statusline` 은 여전히 Claude Code 전용이다 — Codex 에는 이미 자체 상태줄이 있고 `config.toml` 의 `status_line` 으로 설정한다.

## 라이선스

Apache-2.0. [LICENSE](./LICENSE)를 참고.

## Antigravity · 3.11.1

공개 예시는 가상 데이터입니다. Claude Code와 Codex의 기록을 다루는 4개 스킬을 제공합니다. Antigravity 자체 전사나 자동 훅은 지원하지 않습니다.

[Antigravity ZIP](https://github.com/ww-w-ai/super-token-saver/releases/download/v3.11.1/super-token-saver-antigravity.zip) · [Install and verify](https://github.com/ww-w-ai/marketplace#antigravity)
