import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server"
import { NextResponse } from "next/server"
import type { NextFetchEvent, NextRequest } from "next/server"

// Known AI crawlers and scrapers that ignore robots.txt
const BLOCKED_BOTS = [
  "GPTBot", "ChatGPT-User", "CCBot", "anthropic-ai", "Claude-Web",
  "Diffbot", "Bytespider", "cohere-ai", "PerplexityBot", "Imagesift",
  "FacebookBot", "meta-externalagent", "DataForSeoBot", "DotBot",
  "Meltwater", "Applebot-Extended", "Google-Extended", "PetalBot",
  "Scrapy", "python-requests", "aiohttp", "httpx", "curl", "wget",
  "Go-http-client", "Java/", "okhttp",
]

// Paths that are safe from rate limiting (static assets)
const SAFE_PATHS = ["/_next/", "/favicon", "/og-image", "/opengraph", "/icon"]

// Clerk: routes that do NOT require authentication
const isPublicRoute = createRouteMatcher([
  "/", "/sign-in(.*)", "/sign-up(.*)", "/login(.*)", "/signup(.*)",
  "/sitemap.xml", "/robots.txt",
  "/llm.txt", "/llms.txt", "/pricing.json",
  "/api/webhooks(.*)", "/api/send-email", "/api/subscribe", "/api/contact", "/api/walkthrough",
  "/api/checkout", "/api/stripe/webhook",
  "/pricing", "/learn(.*)", "/frameworks(.*)",
  "/blog(.*)", "/about", "/contact",
  "/get-started", "/downloads", "/improvements", "/tools(.*)", "/whats-the-play",
  "/essential-eight",
  "/terms", "/privacy", "/cookies", "/refunds",
  "/unsubscribe", "/unsubscribe(.*)", "/api/unsubscribe",
])

// Graceful fallback: allow all requests if Clerk isn't configured
const hasClerkKeys =
  typeof process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY === "string" &&
  typeof process.env.CLERK_SECRET_KEY === "string" &&
  process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY.length > 0 &&
  process.env.CLERK_SECRET_KEY.length > 0

// Simple in-memory rate limiter
const rateLimit = new Map<string, { count: number; resetAt: number }>()
const RATE_LIMIT_WINDOW = 60_000
const RATE_LIMIT_MAX = 60

function isAeoPath(url: string) {
  return (
    url === "/llm.txt" ||
    url === "/llms.txt" ||
    url === "/pricing.json" ||
    url === "/whats-the-play" ||
    url === "/pricing" ||
    url.startsWith("/learn") ||
    url.startsWith("/frameworks")
  )
}

function applyEdgeRules(request: NextRequest) {
  const url = request.nextUrl.pathname
  const userAgent = request.headers.get("user-agent") || ""
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || request.headers.get("x-real-ip")
    || "unknown"
  const response = NextResponse.next()
  const aeoPath = isAeoPath(url)

  if (!aeoPath) {
    response.headers.set("X-Robots-Tag", "noai, noimageai")
  }
  response.headers.set("X-Content-Type-Options", "nosniff")
  response.headers.set("X-Frame-Options", "DENY")
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin")
  response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")

  const uaLower = userAgent.toLowerCase()
  for (const bot of BLOCKED_BOTS) {
    if (uaLower.includes(bot.toLowerCase())) {
      if (url.startsWith("/api/") || url.startsWith("/admin/")) {
        return new NextResponse("Forbidden", { status: 403 })
      }
      if (!aeoPath) {
        response.headers.set("X-Robots-Tag", "noindex, nofollow, noai, noimageai")
      }
    }
  }

  if (!SAFE_PATHS.some((p) => url.startsWith(p))) {
    const now = Date.now()
    const entry = rateLimit.get(ip)
    if (!entry || now > entry.resetAt) {
      rateLimit.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW })
    } else {
      entry.count++
      if (entry.count > RATE_LIMIT_MAX) {
        return new NextResponse("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "60" },
        })
      }
    }
    if (rateLimit.size > 10000) {
      const cutoff = now - RATE_LIMIT_WINDOW
      for (const [key, val] of rateLimit) {
        if (val.resetAt < cutoff) rateLimit.delete(key)
      }
    }
  }

  return response
}

// Signed-out visitors can submit the feedback widget (POST only). Bot filter
// and edge rate limit in applyEdgeRules still run; the route validates input.
function isPublicFeedbackPost(request: NextRequest) {
  return request.method === "POST" && request.nextUrl.pathname === "/api/feedback"
}

// Real Clerk sign-in page. /login redirects here.
const SIGN_IN_PATH = "/sign-in"

// AI routes that spend the model budget. A route only gets the 401 when it is
// not public — /api/walkthrough stays public and is left alone.
function isAiApiPath(pathname: string) {
  return (
    pathname === "/api/generate" ||
    pathname.startsWith("/api/generate/") ||
    pathname === "/api/walkthrough" ||
    pathname.startsWith("/api/walkthrough/")
  )
}

function signInRequiredResponse() {
  return NextResponse.json(
    { error: "Please sign in to use this tool", signIn: SIGN_IN_PATH },
    { status: 401 },
  )
}

const clerkHandler = hasClerkKeys
  ? clerkMiddleware(async (auth, request: NextRequest) => {
      if (!isPublicRoute(request) && !isPublicFeedbackPost(request)) {
        // auth.protect() returns 404 for unauthenticated Route Handlers.
        // Check the session and return JSON 401 instead, per
        // https://clerk.com/docs/reference/nextjs/app-router/route-handlers
        if (isAiApiPath(request.nextUrl.pathname)) {
          const { isAuthenticated } = await auth()
          if (!isAuthenticated) {
            return signInRequiredResponse()
          }
        }
        await auth.protect()
      }
      return applyEdgeRules(request)
    })
  : null

export default function middleware(request: NextRequest, event: NextFetchEvent) {
  // Stripe must reach the webhook with the raw body. Do not run Clerk or the
  // rate limiter on this path — both have blocked signature verification.
  // /api/generate is unchanged: signed-out calls still get the JSON 401.
  if (request.nextUrl.pathname === "/api/stripe/webhook") {
    return NextResponse.next()
  }
  if (clerkHandler) {
    return clerkHandler(request, event)
  }
  return applyEdgeRules(request)
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|images/|favicon).*)",
    // Missing pages render as /_not-found. Keep clerkMiddleware on that route.
    "/_not-found",
  ],
}
