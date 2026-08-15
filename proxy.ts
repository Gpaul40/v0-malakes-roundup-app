import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

export function proxy(request: NextRequest) {
  const session = request.cookies.get('session')

  // If no session cookie, redirect to login
  if (!session?.value) {
    return NextResponse.redirect(new URL('/login', request.url))
  }

  return NextResponse.next()
}

export const config = {
  // Protect all routes except /login, the cron endpoints and Next.js internals.
  // api/keep-alive must be excluded: the Vercel cron sends no session cookie, so
  // without this it would be redirected to /login and never reach the database.
  matcher: ['/((?!login|api/keep-alive|_next/static|_next/image|favicon\\.ico).*)'],
}
