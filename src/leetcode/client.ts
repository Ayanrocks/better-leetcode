import {
  LeetCodeCookies,
  UserStatus,
  GraphQLResponse,
  GlobalDataResponse,
  Problem,
  ProblemDetails,
  StudyPlanDetails,
  StudyPlanQuestion,
  InterpretResponse,
  SubmitResponse,
  SubmissionCheckResult,
  LeetCodeContest,
  ContestInfo,
} from './types';
import { Logger } from '../logger';

/**
 * The slice of the Fetch API the REST calls below rely on. Both impit's
 * `ImpitResponse` and Node's own `Response` satisfy it, which is what lets the
 * two transports stand in for each other.
 */
interface RestResponse {
  ok: boolean;
  status: number;
  headers: Headers;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

/**
 * Request options the REST calls actually use. Deliberately narrower than the
 * global `RequestInit`: impit declares its own, with `method` as a literal union,
 * and only a shape this narrow is assignable to both.
 */
interface RestInit {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

type RestFetch = (url: string, init: RestInit) => Promise<RestResponse>;

/**
 * Helper to parse a raw cookie string and extract LeetCode session and CSRF token.
 *
 * @param cookieString - The raw cookie header string.
 * @returns Parsed LeetCodeCookies or undefined if key tokens are missing.
 */
export function parseCookies(cookieString: string): LeetCodeCookies | undefined {
  let session: string | undefined;
  let csrfToken: string | undefined;

  const pairs = cookieString.split(';');
  for (const pair of pairs) {
    const trimmed = pair.trim();
    if (!trimmed) {
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();

    if (key === 'LEETCODE_SESSION') {
      session = val;
    } else if (key === 'csrftoken') {
      csrfToken = val;
    }
  }

  if (session !== undefined && csrfToken !== undefined) {
    return { session, csrfToken };
  }
  return undefined;
}

/**
 * Client for interacting with the LeetCode GraphQL API.
 */
export class LeetCodeClient {
  private static readonly USER_AGENT =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:151.0) Gecko/20100101 Firefox/151.0';

  private static readonly DISCUSS_POST_FRAGMENT = `
    fragment DiscussPost on PostNode {
      id
      voteCount
      voteUpCount
      voteStatus
      content
      updationDate
      creationDate
      status
      isHidden
      anonymous
      author {
        isDiscussAdmin
        isDiscussStaff
        username
        nameColor
        activeBadge {
          displayName
          icon
        }
        profile {
          userAvatar
          reputation
          realName
          certificationLevel
        }
        isActive
      }
      authorIsModerator
      isOwnPost
      isSerialized
    }
  `;

  private endpoint = 'https://leetcode.com';
  private cookies: LeetCodeCookies | undefined;
  /**
   * Transport for the Test/Submit REST endpoints, resolved once per session.
   * `undefined` means it has not been resolved yet.
   */
  private static restFetch: RestFetch | undefined;

  /**
   * Resolves the HTTP client used for the Test/Submit REST endpoints.
   *
   * Cloudflare fingerprints the TLS handshake (JA3/JA4) before reading a single
   * header, and Node's own stack is identifiable as a non-browser client. Once
   * Cloudflare challenges a problem path, `fetch` can never clear it — there is
   * no JS engine to run the challenge — so those requests stay stuck on HTTP
   * 403. impit performs the handshake as the impersonated browser would, and
   * supplies the matching User-Agent and client hints itself, so nothing here
   * should override them.
   *
   * impit is a native module, so it is pulled in with `require` inside a
   * try/catch instead of a top-level import: a VSIX packaged without the
   * matching platform binary would otherwise throw while the extension is still
   * activating, taking every unrelated command down with it. Losing impit only
   * costs the Cloudflare workaround, so degrade to `fetch` and record why.
   *
   * @returns The impit-backed transport, or a `fetch` fallback.
   */
  private static getRestFetch(): RestFetch {
    if (LeetCodeClient.restFetch !== undefined) {
      return LeetCodeClient.restFetch;
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { Impit } = require('impit') as typeof import('impit');
      const impit = new Impit({ browser: 'chrome' });
      LeetCodeClient.restFetch = (url, init) => impit.fetch(url, init);
    } catch (err) {
      Logger.getInstance().warn(
        'api',
        'impit could not be loaded; falling back to fetch, so Cloudflare may block Test/Submit',
        { error: err instanceof Error ? err.message : String(err) },
      );
      // The fallback has no browser TLS fingerprint, so it has to at least send
      // a browser User-Agent — impit supplies one of its own, buildRestHeaders
      // deliberately does not.
      LeetCodeClient.restFetch = (url, init) =>
        fetch(url, {
          ...init,
          headers: { ...init.headers, 'User-Agent': LeetCodeClient.USER_AGENT },
        });
    }

    return LeetCodeClient.restFetch;
  }

  /**
   * Performs a REST request through the resolved transport.
   *
   * @param url - The absolute request URL.
   * @param init - Standard fetch init options.
   * @returns The response, from impit or from `fetch`.
   */
  private async fetchRest(url: string, init: RestInit): Promise<RestResponse> {
    return LeetCodeClient.getRestFetch()(url, init);
  }

  /**
   * Response headers worth keeping in an error log. Anything outside this list
   * is dropped: a response may carry Set-Cookie or other credentials, and the
   * log is written to disk.
   */
  private static readonly DIAGNOSTIC_HEADERS = ['cf-mitigated', 'cf-ray', 'content-type'];

  /**
   * Detects a Cloudflare bot challenge, which surfaces as a plain HTTP 403.
   *
   * Keyed on `cf-mitigated` alone: an HTML 403 is not proof by itself, since
   * LeetCode can reject with HTML too, and mislabelling that sends the user
   * chasing a Cloudflare problem they do not have.
   *
   * @param headers - The response headers.
   * @returns True when Cloudflare mitigated the request rather than LeetCode.
   */
  private static isCloudflareChallenge(headers: Headers): boolean {
    return headers.get('cf-mitigated') === 'challenge';
  }

  /**
   * Extracts the allowlisted diagnostic headers from a response.
   *
   * @param headers - The response headers.
   * @returns The subset safe to log.
   */
  private static pickDiagnosticHeaders(headers: Headers): Record<string, string> {
    const picked: Record<string, string> = {};
    for (const name of LeetCodeClient.DIAGNOSTIC_HEADERS) {
      const value = headers.get(name);
      if (value !== null) {
        picked[name] = value;
      }
    }
    return picked;
  }

  /**
   * Updates the target LeetCode endpoint (e.g. https://leetcode.com or https://leetcode.cn).
   *
   * @param endpoint - The target endpoint base URL.
   */
  public setEndpoint(endpoint: string): void {
    this.endpoint = endpoint.replace(/\/+$/, '');
  }

  /**
   * Returns the current LeetCode endpoint.
   *
   * @returns The base URL of the LeetCode endpoint.
   */
  public getEndpoint(): string {
    return this.endpoint;
  }

  /**
   * Sets the cookie credentials from a raw cookie string.
   *
   * @param cookieString - The raw cookie string containing session and csrf tokens.
   */
  public setCookieString(cookieString: string): void {
    const parsed = parseCookies(cookieString);
    if (!parsed) {
      throw new Error('Invalid cookie string: LEETCODE_SESSION and csrftoken are required.');
    }
    this.cookies = parsed;
  }

  /**
   * Returns whether the client has credentials configured.
   *
   * @returns True if session and CSRF cookies are set, false otherwise.
   */
  public hasCredentials(): boolean {
    return this.cookies !== undefined;
  }

  /**
   * Clears the current credentials from the client.
   */
  public clearCredentials(): void {
    this.cookies = undefined;
  }

  /**
   * Executes a GraphQL query against the LeetCode API.
   *
   * @param query - The GraphQL query string.
   * @param variables - Variables to pass along with the query.
   * @returns The typed data response from GraphQL.
   */
  public async query<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
    const url = `${this.endpoint}/graphql/`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': LeetCodeClient.USER_AGENT,
      Referer: this.endpoint,
      Origin: this.endpoint,
    };

    if (this.cookies) {
      const { session, csrfToken } = this.cookies;
      headers['Cookie'] = `LEETCODE_SESSION=${session}; csrftoken=${csrfToken};`;
      headers['x-csrftoken'] = csrfToken;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      Logger.getInstance().error(
        'api',
        `GraphQL request failed with HTTP ${response.status}. Response: ${errorText}`,
        {
          url,
        },
      );
      throw new Error(`HTTP error! status: ${response.status} - ${errorText}`);
    }

    const result = (await response.json()) as GraphQLResponse<T>;

    if (result.errors && result.errors.length > 0) {
      const firstError = result.errors[0];
      const errMsg = firstError ? firstError.message : 'Unknown GraphQL error';
      Logger.getInstance().error('api', `GraphQL error: ${errMsg}`, { url });
      throw new Error(errMsg);
    }

    if (result.data === undefined) {
      Logger.getInstance().error('api', 'GraphQL response returned no data', { url });
      throw new Error('GraphQL response returned no data.');
    }

    Logger.getInstance().debug(
      'api',
      `GraphQL request completed: ${query.substring(0, 100).replace(/\n/g, ' ')}...`,
      { url, data: result.data },
    );
    return result.data;
  }

  /**
   * Fetches the profile and sign-in status of the authenticated user.
   *
   * @returns UserStatus containing session information.
   */
  public async getUserStatus(): Promise<UserStatus> {
    const queryStr = `
      query globalData {
        userStatus {
          isSignedIn
          isPremium
          username
          realName
          avatar
          userSlug
          isAdmin
        }
      }
    `;

    const data = await this.query<GlobalDataResponse>(queryStr);
    return data.userStatus;
  }

  /**
   * Fetches the current daily coding challenge.
   *
   * @returns A promise that resolves to the daily challenge problem, or undefined if not found.
   */
  public async getDailyChallenge(): Promise<Problem | undefined> {
    const queryStr = `
      query questionOfToday {
        activeDailyCodingChallengeQuestion {
          date
          link
          question {
            frontendQuestionId: questionFrontendId
            title
            titleSlug
            difficulty
            acRate
            paidOnly: isPaidOnly
            status
            topicTags {
              name
              slug
            }
          }
        }
      }
    `;
    interface DailyChallengeResponse {
      activeDailyCodingChallengeQuestion: {
        question: Problem;
      } | null;
    }
    const data = await this.query<DailyChallengeResponse>(queryStr);
    if (
      data === undefined ||
      data.activeDailyCodingChallengeQuestion === null ||
      data.activeDailyCodingChallengeQuestion === undefined
    ) {
      return undefined;
    }
    return data.activeDailyCodingChallengeQuestion.question;
  }

  /**
   * Fetches a paginated list of problems.
   *
   * @param skip - The number of problems to skip for pagination.
   * @param limit - The maximum number of problems to return.
   * @returns A promise that resolves to an array of problems.
   */
  public async getProblems(skip: number = 0, limit: number = 50): Promise<Problem[]> {
    const queryStr = `
      query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
        problemsetQuestionList: questionList(
          categorySlug: $categorySlug
          limit: $limit
          skip: $skip
          filters: $filters
        ) {
          total: totalNum
          questions: data {
            frontendQuestionId: questionFrontendId
            title
            titleSlug
            difficulty
            acRate
            paidOnly: isPaidOnly
            status
            topicTags {
              name
              slug
            }
          }
        }
      }
    `;
    const variables = {
      categorySlug: '',
      skip,
      limit,
      filters: {},
    };
    const data = await this.query<{
      problemsetQuestionList: { total: number; questions: Problem[] };
    }>(queryStr, variables);
    if (data === undefined || data.problemsetQuestionList === undefined) {
      return [];
    }
    return data.problemsetQuestionList.questions;
  }

  /**
   * Fetches the complete problem catalog by paginating through all results.
   * LeetCode's API caps responses at ~100 problems per request, so this
   * method fetches in batches until all problems are retrieved.
   *
   * @param batchSize - Number of problems to request per batch (default: 100).
   * @returns The full list of all problems on the platform.
   */
  public async getAllProblems(batchSize: number = 100): Promise<Problem[]> {
    const queryStr = `
      query problemsetQuestionList($categorySlug: String, $limit: Int, $skip: Int, $filters: QuestionListFilterInput) {
        problemsetQuestionList: questionList(
          categorySlug: $categorySlug
          limit: $limit
          skip: $skip
          filters: $filters
        ) {
          total: totalNum
          questions: data {
            frontendQuestionId: questionFrontendId
            title
            titleSlug
            difficulty
            acRate
            paidOnly: isPaidOnly
            status
            topicTags {
              name
              slug
            }
          }
        }
      }
    `;

    // First batch — learn total count
    const firstData = await this.query<{
      problemsetQuestionList: { total: number; questions: Problem[] };
    }>(queryStr, { categorySlug: '', skip: 0, limit: batchSize, filters: {} });

    if (firstData === undefined || firstData.problemsetQuestionList === undefined) {
      return [];
    }

    const total = firstData.problemsetQuestionList.total;
    const allProblems: Problem[] = [...firstData.problemsetQuestionList.questions];

    // Fetch remaining pages concurrently in batches
    const remainingPages: number[] = [];
    for (let skip = batchSize; skip < total; skip += batchSize) {
      remainingPages.push(skip);
    }

    if (remainingPages.length > 0) {
      const pageResults = await Promise.all(
        remainingPages.map(async (skip) => {
          const data = await this.query<{
            problemsetQuestionList: { total: number; questions: Problem[] };
          }>(queryStr, { categorySlug: '', skip, limit: batchSize, filters: {} });
          if (data === undefined || data.problemsetQuestionList === undefined) {
            return [];
          }
          return data.problemsetQuestionList.questions;
        }),
      );

      for (const pageProblems of pageResults) {
        allProblems.push(...pageProblems);
      }
    }

    return allProblems;
  }

  /**
   * Fetches detailed information for a specific problem.
   *
   * @param titleSlug - The URL slug of the problem.
   * @returns A promise that resolves to the detailed problem information.
   */
  public async getProblemDetails(titleSlug: string): Promise<ProblemDetails> {
    const queryStr = `
      query questionData($titleSlug: String!) {
        questionDiscussionTopic(questionSlug: $titleSlug) {
          id
        }
        question(titleSlug: $titleSlug) {
          questionId
          questionFrontendId
          title
          titleSlug
          content
          difficulty
          paidOnly: isPaidOnly
          codeSnippets {
            lang
            langSlug
            code
          }
          sampleTestCase
          exampleTestcases
          metaData
          hints
          topicTags {
            name
            slug
          }
        }
      }
    `;
    const variables = { titleSlug };
    const data = await this.query<{
      question: ProblemDetails;
      questionDiscussionTopic?: { id: number };
    }>(queryStr, variables);

    if (
      data.question !== undefined &&
      data.question !== null &&
      data.questionDiscussionTopic !== undefined &&
      data.questionDiscussionTopic !== null
    ) {
      data.question.topicId = data.questionDiscussionTopic.id;
    }

    return data.question;
  }

  /**
   * Fetches detailed questions and structure for a specific study plan.
   *
   * @param planSlug - The URL slug of the study plan.
   * @returns A promise that resolves to the study plan details.
   */
  public async getStudyPlan(planSlug: string): Promise<StudyPlanDetails> {
    const queryStr = `
      query studyPlanV2Detail($planSlug: String!) {
        studyPlanV2Detail(planSlug: $planSlug) {
          name
          description
          planSubGroups {
            name
            slug
            questions {
              title
              titleSlug
              difficulty
              questionFrontendId
              paidOnly
              status
            }
          }
        }
      }
    `;
    const variables = { planSlug };
    const data = await this.query<{ studyPlanV2Detail: StudyPlanDetails }>(queryStr, variables);
    return data.studyPlanV2Detail;
  }

  /**
   * Fetches the user's favorite lists.
   *
   * @returns A promise that resolves to an array of favorite lists with name and slug.
   */
  public async getFavoriteLists(): Promise<{ name: string; slug: string }[]> {
    const queryStr = `
      query myFavoriteList {
        myCreatedFavoriteList {
          favorites {
            name
            slug
          }
        }
        myCollectedFavoriteList {
          favorites {
            name
            slug
          }
        }
      }
    `;
    interface FavoriteListResponse {
      myCreatedFavoriteList?: { favorites?: { name: string; slug: string }[] };
      myCollectedFavoriteList?: { favorites?: { name: string; slug: string }[] };
    }
    const data = await this.query<FavoriteListResponse>(queryStr);
    const lists: { name: string; slug: string }[] = [];
    if (data?.myCreatedFavoriteList?.favorites) {
      lists.push(...data.myCreatedFavoriteList.favorites);
    }
    if (data?.myCollectedFavoriteList?.favorites) {
      lists.push(...data.myCollectedFavoriteList.favorites);
    }
    return lists;
  }

  /**
   * Fetches problems for a specific favorite list.
   *
   * @param favoriteSlug - The slug of the favorite list.
   * @returns A promise that resolves to the questions in the favorite list.
   */
  public async getFavoriteListProblems(favoriteSlug: string): Promise<StudyPlanQuestion[]> {
    const queryStr = `
      query favoriteQuestionList($favoriteSlug: String!) {
        favoriteQuestionList(favoriteSlug: $favoriteSlug) {
          questions {
            titleSlug
            title
            questionFrontendId
            difficulty
            paidOnly
            status
          }
        }
      }
    `;
    const variables = { favoriteSlug };
    interface FavoriteQuestionListResponse {
      favoriteQuestionList?: { questions?: StudyPlanQuestion[] };
    }
    const data = await this.query<FavoriteQuestionListResponse>(queryStr, variables);
    if (!data?.favoriteQuestionList?.questions) {
      return [];
    }
    return data.favoriteQuestionList.questions;
  }

  // ── REST API Methods (Test / Submit) ──────────────────────────────

  /**
   * Builds common HTTP headers for REST API requests.
   * Includes cookie auth, CSRF token, and origin headers.
   *
   * The Sec-Fetch-* trio is what a browser stamps on every XHR and cannot be
   * suppressed from page JavaScript. Cloudflare challenges these endpoints when
   * they are missing — measured on interpret_solution, adding them alone turns
   * a `cf-mitigated: challenge` into a pass. impit supplies the User-Agent and
   * client hints itself; those are identity, these are request context.
   *
   * @returns The request headers key-value map.
   */
  private buildRestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Referer: this.endpoint,
      Origin: this.endpoint,
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-origin',
    };

    if (this.cookies) {
      const { session, csrfToken } = this.cookies;
      headers['Cookie'] = `LEETCODE_SESSION=${session}; csrftoken=${csrfToken};`;
      headers['x-csrftoken'] = csrfToken;
    }

    return headers;
  }

  /**
   * Returns a promise that resolves after the specified delay.
   *
   * @param ms - Milliseconds to wait.
   * @returns A promise that resolves after the timeout.
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Runs the user's code against the provided test cases (interpret/test mode).
   * Does NOT count as a formal submission.
   *
   * @param titleSlug - The problem's URL slug (e.g., 'two-sum').
   * @param questionId - The numeric question ID from LeetCode.
   * @param lang - The LeetCode language slug (e.g., 'golang', 'python3').
   * @param typedCode - The user's solution code.
   * @param testCases - Newline-separated test case inputs.
   * @returns The interpret response containing the interpret_id for polling.
   */
  public async interpretSolution(
    titleSlug: string,
    questionId: string,
    lang: string,
    typedCode: string,
    testCases: string,
  ): Promise<InterpretResponse> {
    const url = `${this.endpoint}/problems/${encodeURIComponent(titleSlug)}/interpret_solution/`;
    const headers = this.buildRestHeaders();

    Logger.getInstance().debug('api', `Interpret request: ${titleSlug}`, { lang, questionId });

    const response = await this.fetchRest(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        lang,
        question_id: questionId,
        typed_code: typedCode,
        data_input: testCases,
      }),
    });

    if (!response.ok) {
      // A Cloudflare challenge and a LeetCode rejection both surface as a bare
      // 403; only the body and headers tell them apart.
      const challenged = LeetCodeClient.isCloudflareChallenge(response.headers);
      Logger.getInstance().error('api', `Interpret request failed with status ${response.status}`, {
        titleSlug,
        cloudflareChallenge: challenged,
        body: (await response.text()).slice(0, 500),
        responseHeaders: LeetCodeClient.pickDiagnosticHeaders(response.headers),
      });
      throw new Error(
        challenged
          ? `Cloudflare is challenging "${titleSlug}" (HTTP ${response.status}).`
          : `Interpret request failed with status ${response.status}`,
      );
    }

    const result = (await response.json()) as InterpretResponse;
    Logger.getInstance().info('api', `Interpret submitted: ${titleSlug}`, {
      interpretId: result.interpret_id,
      data: result,
    });
    return result;
  }

  /**
   * Submits the user's code as a formal solution attempt.
   *
   * @param titleSlug - The problem's URL slug.
   * @param questionId - The numeric question ID.
   * @param lang - The LeetCode language slug.
   * @param typedCode - The user's solution code.
   * @returns The submit response containing the submission_id for polling.
   */
  public async submit(
    titleSlug: string,
    questionId: string,
    lang: string,
    typedCode: string,
  ): Promise<SubmitResponse> {
    const url = `${this.endpoint}/problems/${encodeURIComponent(titleSlug)}/submit/`;
    const headers = this.buildRestHeaders();

    Logger.getInstance().debug('api', `Submit request: ${titleSlug}`, { lang, questionId });

    const response = await this.fetchRest(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        lang,
        question_id: questionId,
        typed_code: typedCode,
      }),
    });

    if (!response.ok) {
      const challenged = LeetCodeClient.isCloudflareChallenge(response.headers);
      Logger.getInstance().error('api', `Submit request failed with status ${response.status}`, {
        titleSlug,
        cloudflareChallenge: challenged,
        body: (await response.text()).slice(0, 500),
        responseHeaders: LeetCodeClient.pickDiagnosticHeaders(response.headers),
      });
      throw new Error(
        challenged
          ? `Cloudflare is challenging "${titleSlug}" (HTTP ${response.status}).`
          : `Submit request failed with status ${response.status}`,
      );
    }

    const result = (await response.json()) as SubmitResponse;
    Logger.getInstance().info('api', `Submit submitted: ${titleSlug}`, {
      submissionId: result.submission_id,
      data: result,
    });
    return result;
  }

  /**
   * Polls LeetCode's check endpoint until the submission is evaluated.
   * Retries every 1.5 seconds for up to 30 attempts (~45 seconds).
   *
   * @param submissionId - The interpret_id or submission_id to check.
   * @returns The complete submission result with status, runtime, memory, etc.
   * @throws Error if polling exceeds the maximum number of attempts.
   */
  public async checkSubmissionStatus(submissionId: string): Promise<SubmissionCheckResult> {
    const url = `${this.endpoint}/submissions/detail/${encodeURIComponent(String(submissionId))}/check/`;
    const headers = this.buildRestHeaders();
    const maxAttempts = 30;
    const pollIntervalMs = 1500;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const response = await this.fetchRest(url, { method: 'GET', headers });

      if (!response.ok) {
        // Same treatment as interpret/submit: Cloudflare can challenge this
        // endpoint too, after the submission itself went through.
        const challenged = LeetCodeClient.isCloudflareChallenge(response.headers);
        Logger.getInstance().error(
          'api',
          `Submission check failed with status ${response.status}`,
          {
            submissionId,
            cloudflareChallenge: challenged,
            body: (await response.text()).slice(0, 500),
            responseHeaders: LeetCodeClient.pickDiagnosticHeaders(response.headers),
          },
        );
        throw new Error(
          challenged
            ? `Cloudflare is challenging the submission check (HTTP ${response.status}).`
            : `Submission check failed with status ${response.status}`,
        );
      }

      const result = (await response.json()) as SubmissionCheckResult;

      if (result.state !== 'PENDING' && result.state !== 'STARTED') {
        Logger.getInstance().info('api', `Submission check completed: ${result.status_msg}`, {
          submissionId,
          statusCode: result.status_code,
          runtime: result.status_runtime,
          data: result,
        });
        return result;
      }

      Logger.getInstance().debug(
        'api',
        `Polling submission ${submissionId}: attempt ${attempt + 1}/${maxAttempts}`,
      );
      await this.delay(pollIntervalMs);
    }

    Logger.getInstance().error('api', `Submission check timed out after ${maxAttempts} attempts`, {
      submissionId,
    });
    throw new Error('Submission check timed out after 30 attempts. Please try again.');
  }

  /**
   * Fetches the list of past contests.
   * Uses contestV2HistoryContests GraphQL query, and falls back to
   * contestV2PastContest if empty or failing.
   *
   * @param limit - The maximum number of contests to fetch.
   * @returns A promise that resolves to an array of contests.
   */
  public async getContests(limit: number = 5): Promise<LeetCodeContest[]> {
    try {
      const queryStr = `
        query contestV2HistoryContests($skip: Int!, $limit: Int!) {
          contestV2HistoryContests(skip: $skip, limit: $limit) {
            totalNum
            contests {
              titleSlug
              title
              titleCn
              startTime
              duration
              cardImg
              cardImgApp
              companyWatermark
              solved
              totalQuestions
            }
          }
        }
      `;
      const data = await this.query<{
        contestV2HistoryContests: { contests: LeetCodeContest[] } | null;
      }>(queryStr, { skip: 0, limit });
      if (
        data?.contestV2HistoryContests?.contests &&
        data.contestV2HistoryContests.contests.length > 0
      ) {
        return data.contestV2HistoryContests.contests;
      }
    } catch (err) {
      Logger.getInstance().warn(
        'api',
        'contestV2HistoryContests query failed, attempting fallback',
        err,
      );
    }

    // Fallback query
    const fallbackQuery = `
      query contestV2PastContest {
        contestV2PastLlmContest {
          titleSlug
          title
          titleCn
          startTime
          duration
          cardImg
          cardImgApp
        }
      }
    `;
    const fallbackData = await this.query<{
      contestV2PastLlmContest: LeetCodeContest[] | null;
    }>(fallbackQuery);
    return fallbackData?.contestV2PastLlmContest ?? [];
  }

  /**
   * Fetches info and questions for a specific contest.
   *
   * @param contestSlug - The URL slug of the contest.
   * @returns A promise that resolves to the contest details and questions.
   */
  public async getContestInfo(contestSlug: string): Promise<ContestInfo> {
    const queryStr = `
      query contest($contestSlug: String!) {
        contest(titleSlug: $contestSlug) {
          title
          titleSlug
          description
          startTime
          duration
          questions {
            title
            titleSlug
            credit
            questionId
          }
        }
      }
    `;

    Logger.getInstance().debug('api', `Fetching contest info: ${contestSlug}`);
    interface ContestInfoGraphQLResponse {
      contest?: {
        title?: string;
        titleSlug?: string;
        description?: string;
        startTime?: number;
        duration?: number;
        questions?: Array<{
          title?: string;
          titleSlug?: string;
          credit?: number;
          questionId?: string;
        }>;
      };
    }
    const data = await this.query<ContestInfoGraphQLResponse>(queryStr, { contestSlug });

    if (
      data === undefined ||
      data === null ||
      data.contest === undefined ||
      data.contest === null
    ) {
      throw new Error(`Contest info request failed for ${contestSlug}`);
    }

    const contestData = data.contest;

    // Map GraphQL response to the expected ContestInfo structure
    return {
      contest: {
        title:
          contestData.title !== undefined && contestData.title !== null && contestData.title !== ''
            ? contestData.title
            : '',
        title_slug:
          contestData.titleSlug !== undefined &&
          contestData.titleSlug !== null &&
          contestData.titleSlug !== ''
            ? contestData.titleSlug
            : contestSlug,
        description:
          contestData.description !== undefined &&
          contestData.description !== null &&
          contestData.description !== ''
            ? contestData.description
            : '',
        start_time:
          contestData.startTime !== undefined && contestData.startTime !== null
            ? contestData.startTime
            : 0,
        duration:
          contestData.duration !== undefined && contestData.duration !== null
            ? contestData.duration
            : 0,
      },
      questions: (contestData.questions !== undefined && contestData.questions !== null
        ? contestData.questions
        : []
      ).map((q) => {
        const parsed =
          q.questionId !== undefined && q.questionId !== null && q.questionId !== ''
            ? parseInt(q.questionId, 10)
            : 0;
        return {
          question_id: !Number.isNaN(parsed) ? parsed : 0,
          credit: q.credit !== undefined && q.credit !== null ? q.credit : 0,
          difficulty: 0, // Fallback since the query doesn't fetch it
          title: q.title !== undefined && q.title !== null ? q.title : '',
          title_slug: q.titleSlug !== undefined && q.titleSlug !== null ? q.titleSlug : '',
        };
      }),
    };
  }

  /**
   * Fetches top-level discussion comments for a specific topic (problem).
   *
   * @param topicId - The ID of the discussion topic.
   * @param pageNo - The page number to fetch.
   * @param numPerPage - The number of comments per page.
   * @param orderBy - The sorting order for comments (e.g. 'newest_to_oldest').
   * @returns A promise that resolves to the discussion comments or undefined if it fails.
   */
  public async getDiscussionComments(
    topicId: number,
    pageNo: number = 1,
    numPerPage: number = 10,
    orderBy: string = 'newest_to_oldest',
  ): Promise<import('./types').TopicCommentsResponse | undefined> {
    const queryStr = `
      query questionDiscussComments($topicId: Int!, $orderBy: String = "newest_to_oldest", $pageNo: Int = 1, $numPerPage: Int = 10) {
        topicComments(
          topicId: $topicId
          orderBy: $orderBy
          pageNo: $pageNo
          numPerPage: $numPerPage
        ) {
          data {
            id
            ipRegion
            pinned
            pinnedBy {
              username
            }
            post {
              ...DiscussPost
            }
            intentionTag {
              slug
            }
            numChildren
          }
          totalNum
        }
      }
      
      ${LeetCodeClient.DISCUSS_POST_FRAGMENT}
    `;

    const variables = { topicId, pageNo, numPerPage, orderBy };
    try {
      const data = await this.query<{ topicComments: import('./types').TopicCommentsResponse }>(
        queryStr,
        variables,
      );
      return data?.topicComments;
    } catch (err) {
      Logger.getInstance().error('api', 'Failed to fetch discussion comments', err);
      return undefined;
    }
  }

  /**
   * Fetches replies for a specific top-level discussion comment.
   *
   * @param commentId - The ID of the top-level comment.
   * @param skip - The number of replies to skip for pagination.
   * @param first - The number of replies to fetch.
   * @returns A promise that resolves to the comment replies or undefined if it fails.
   */
  public async getCommentReplies(
    commentId: string,
    skip: number = 0,
    first: number = 10,
  ): Promise<import('./types').CommentReplyConnection | undefined> {
    const queryStr = `
      query commentReplies($commentId: ID!, $skip: Int, $first: Int) {
        commentReplyConnection(commentId: $commentId, skip: $skip, first: $first) {
          totalNum
          edges {
            node {
              id
              pinned
              pinnedBy {
                username
              }
              post {
                ...DiscussPost
              }
            }
          }
        }
      }
      
      ${LeetCodeClient.DISCUSS_POST_FRAGMENT}
    `;

    const variables = { commentId, skip, first };
    try {
      const data = await this.query<{
        commentReplyConnection: import('./types').CommentReplyConnection;
      }>(queryStr, variables);
      return data?.commentReplyConnection;
    } catch (err) {
      Logger.getInstance().error('api', 'Failed to fetch comment replies', err);
      return undefined;
    }
  }
}
