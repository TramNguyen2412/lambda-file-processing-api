import {
  AuthenticationDetails,
  CognitoUser,
  CognitoUserAttribute,
  CognitoUserPool,
} from 'amazon-cognito-identity-js';

const USER_POOL_ID = import.meta.env.VITE_COGNITO_USER_POOL_ID || 'ap-southeast-2_C9gL8d7oB';
const CLIENT_ID = import.meta.env.VITE_COGNITO_CLIENT_ID || '4asn9au63bobbthj5tv02qm0so';

export const isCognitoConfigured = Boolean(USER_POOL_ID && CLIENT_ID);

function getUserPool(): CognitoUserPool {
  if (!isCognitoConfigured) {
    throw new Error('Cognito environment variables are not configured');
  }
  return new CognitoUserPool({ UserPoolId: USER_POOL_ID, ClientId: CLIENT_ID });
}

export async function signUp(email: string, password: string, name: string): Promise<void> {
  const pool = getUserPool();
  const attrs = [
    new CognitoUserAttribute({ Name: 'email', Value: email }),
    new CognitoUserAttribute({ Name: 'name', Value: name }),
  ];
  await new Promise<void>((resolve, reject) => {
    pool.signUp(email, password, attrs, [], (err) => (err ? reject(err) : resolve()));
  });
}

export async function confirmSignUp(email: string, code: string): Promise<void> {
  const user = new CognitoUser({ Username: email, Pool: getUserPool() });
  await new Promise<void>((resolve, reject) => {
    user.confirmRegistration(code, true, (err) => (err ? reject(err) : resolve()));
  });
}

export async function signIn(email: string, password: string): Promise<string> {
  const user = new CognitoUser({ Username: email, Pool: getUserPool() });
  const authDetails = new AuthenticationDetails({ Username: email, Password: password });
  return new Promise<string>((resolve, reject) => {
    user.authenticateUser(authDetails, {
      onSuccess: (session) => resolve(session.getIdToken().getJwtToken()),
      onFailure: (err) => reject(err),
    });
  });
}

export function signOut(email: string): void {
  if (!isCognitoConfigured || !email) return;
  const user = new CognitoUser({ Username: email, Pool: getUserPool() });
  user.signOut();
}

export async function refreshSessionToken(): Promise<string | null> {
  if (!isCognitoConfigured) return null;
  const user = getUserPool().getCurrentUser();
  if (!user) return null;
  return new Promise<string | null>((resolve) => {
    user.getSession((err: Error | null, session: { isValid: () => boolean; getIdToken: () => { getJwtToken: () => string } } | null) => {
      if (err || !session || !session.isValid()) {
        resolve(null);
      } else {
        resolve(session.getIdToken().getJwtToken());
      }
    });
  });
}
