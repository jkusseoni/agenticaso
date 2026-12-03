export async function auth() {
  return globalThis.__rc1ClerkAuth || { userId: null };
}

export async function clerkClient() {
  return {
    users: {
      async getUser(id) {
        return {
          id,
          primaryEmailAddress: { emailAddress: "rc1-dashboard@example.test" },
          emailAddresses: [],
          publicMetadata: {},
        };
      },
    },
  };
}

export function clerkMiddleware() {
  return function middleware() {
    return undefined;
  };
}
