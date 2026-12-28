/** What belongs to the person and not to a project: logins, keys, variables and files. Without their secrets, which no answer has. */
export interface Logins {
  logins: Login[];
  /**
   * `closed` waits for `LoginStore.unlock`, and the list is empty until then. `open` has got its key since the engine has
   * started, and `none` needs none. With `lost`, the browser's key that everything is encrypted with is gone. The list
   * then starts again.
   */
  lock: 'none' | 'open' | 'closed' | 'lost';
  /** What opens them, for `open` and `closed`. */
  protection: LoginProtection | null;
  /** What programs have not got since the engine has started, the newest first. */
  refusals: LoginRefusal[];
}

import type { AccessState } from './access.ts';
import type { EnvironmentNeed } from './environment-types.ts';

/**
 * How the page gets the key: from a password, from a passkey, or from the browser itself, which nobody is asked for. The
 * engine only keeps this, and never sees a password. Bytes are in base64.
 */
export interface LoginProtection {
  kind: 'browser' | 'password' | 'passkey';
  salt: string;
  /** How often a password was hashed. */
  rounds: number;
  /** The ID of the passkey. */
  credential: string;
}

/** Somebody has said no. */
export interface LoginRefusal {
  time: number;
  asker: LoginAsker;
  wants: LoginWant;
  /** After three in a row, the project gets the same answer without a question, until `LoginStore.askAgain`. */
  isQuiet: boolean;
}

export interface Login {
  id: string;
  /** `git` is for Git over HTTPS, `registry` for images, `ssh` for keys, and `file` for a file or folder of the host. */
  kind: 'git' | 'registry' | 'ssh' | 'variable' | 'file';
  /** The server, for `git` and `registry`: `github.com`, `docker.io`. With `http://` if the way to it is not encrypted. */
  site: string | null;
  /** A token that only opens this repository of the server: `acme/shop`. */
  repository: string | null;
  /** The account at the server, the name of a key or of a variable, or the path of a file. */
  name: string;
  /** The public half of an SSH key, as in `id_ed25519.pub`, and what `ssh-keygen -l` shows. */
  key: { text: string; fingerprint: string } | null;
  /** Without a secret, it is only a setting. All projects have it, and nobody is asked. */
  isSecret: boolean;
  /** Of a variable that is only a setting. */
  value: string | null;
  created: number;
  /** The program that has signed in. Null if somebody has added it by hand. */
  createdBy: LoginAsker | null;
  permissions: LoginPermission[];
  /** The last time. */
  used: LoginUse | null;
}

/** What a project may do without a question. */
export interface LoginPermission {
  project: LoginProject;
  /**
   * Only there: a repository for Git and images (`github.com/acme/shop`), and for SSH a server (`github.com`), the
   * fingerprint of its key, or `sign:git` for signing commits. Null means everywhere: variables and files have no place,
   * and whoever has signed in in this project has had the login itself.
   */
  at: string | null;
  /** Also `git push` and `docker push`. */
  mayWrite: boolean;
  /** The project may have the secret itself. Without this, Cauldron only signs in for it. */
  gives: boolean;
  since: number;
  used: LoginUse | null;
}

/** A dev environment with everything that belongs to it. Another one can get the same name later, but not the same ID. */
export interface LoginProject {
  id: string;
  name: string;
}

/**
 * Which program it was. The engine finds this out itself: a program cannot claim to be in another project.
 * But every program chooses its own command line, so `command`, `startedBy` and `agent` are only hints.
 */
export interface LoginAsker {
  project: LoginProject | null;
  /** The name of the container: `shop-dev`. */
  container: string;
  /** As somebody would type it: `git push`. */
  command: string;
  /** The command that has started it, if it was a program: `npm run release`. */
  startedBy: string | null;
  /** The agent that has started it: `Claude Code`. */
  agent: string | null;
  /** What the window calls the session of the agent, if its tools have asked. */
  session?: string;
}

export interface LoginUse {
  time: number;
  asker: LoginAsker;
  /** As in `LoginPermission`. */
  at: string | null;
}

/** A program waits until somebody has answered this. */
export interface LoginQuestion {
  id: string;
  since: number;
  asker: LoginAsker;
  wants: LoginWant;
  /** Those that fit, the best one first. Without any, somebody has to sign in. */
  logins: Login[];
  /** The server does not accept the first one any more. */
  isRefused: boolean;
  /** How many more of the same project come after this one. */
  behind: number;
}

export type ContainerAct = 'create' | 'start' | 'stop' | 'restart' | 'remove' | 'run' | 'other';

/** What a program wants of another project: a port by its number, everything else by its name. */
export interface OtherThing {
  kind: 'container' | 'network' | 'volume' | 'port';
  name: string;
}

export type LoginWant =
  | {
      kind: 'git';
      /** As in `Login`. */
      site: string;
      repository: string;
      /** The whole address, for example `https://github.com/acme/shop.git`. */
      address: string;
      write: boolean;
      /** The program gets the token itself. Otherwise, Cauldron signs in, and nothing in the container sees it. */
      gives: boolean;
      /** The account in the address. */
      account: string | null;
      /** What the server calls itself: `GitLab`, `Gitea`. */
      realm: string | null;
    }
  | { kind: 'registry'; site: string; repository: string; write: boolean }
  | {
      kind: 'ssh';
      /** Null if nobody knows whose key the server has shown. */
      site: string | null;
      /** The fingerprint of this key. Null if the program has not said where it signs in, and then nobody can find out. */
      serverKey: string | null;
      /** Who it wants to be there: `git`. */
      account: string | null;
      /** It signs a file or a commit, and does not sign in. */
      isSignature: boolean;
    }
  | { kind: 'variable'; name: string }
  /** `program` if it has the login of one, such as `Claude Code`. */
  | { kind: 'file'; path: string; write: boolean; program?: string }
  | {
      /** An agent wants to do this with Cauldron's tools, or a program with Docker's socket. */
      kind: 'act';
      /** `other` only comes from the socket. The command says what it is. */
      act: ContainerAct;
      /** The name of a container, or the image for a new one. */
      what: string;
      /** For `run` and `create`, as somebody would type it. From the socket, it is there for all of them. */
      command: string | null;
      /** "Always" is for all programs that use the socket then, and not for the tools of agents. */
      isSocket: boolean;
    }
  /** Something in the page wants to allow the project more, see `Access.change`. `id`, `what` and `covers` are those of the line. */
  | { kind: 'access'; id: string; what: string; covers: string | null; state: AccessState }
  /** A program wants something that belongs to another project. The answer can only be 'project', for all of it, or 'no'. */
  | { kind: 'project'; project: LoginProject; thing: OtherThing }
  /** What the file `.cauldron` of a project says that it needs, as far as it does not have it yet. */
  | { kind: 'needs'; needs: LoginNeed[]; form?: string }
  /** Something needs the logins, and they are locked. `LoginStore.unlock` is the answer, or `no`. It is not about a project. */
  | { kind: 'unlock'; by: LoginProtection }
  | {
      /**
       * Something else, in the words of the program: the passphrase of a key, for example. It can say anything, also
       * what is not true, and it gets what somebody types. So show the text as a quote, and who has said it.
       */
      kind: 'text';
      text: string;
      /** `confirm` is yes or no. Nobody has to answer `none`: it goes away when the program goes on. */
      prompt: 'text' | 'confirm' | 'none';
    };

export interface LoginNeed {
  need: EnvironmentNeed;
  /** Variables with this name that the person has, the best one first. They say which projects use them. */
  offers: Login[];
}

/** One thing for a project that needs it. */
export interface LoginGift {
  kind: 'variable' | 'file';
  name: string;
  /** The value of a variable. It stays in the list, and only this project gets it. */
  value?: string;
  /** Or one of the offers, by its ID. A file needs neither, but it has to be there. */
  login?: string;
}

export interface LoginAnswer {
  /** For the project from now on, only for this command, or not at all. */
  allow: 'project' | 'once' | 'no';
  /** Which one, by its ID. Without it, the first one of the question. */
  login?: string;
  /** A new one, for `git` and `registry`. It stays in the list. `repository` says that the token only opens this one. */
  signIn?: { account: string; secret: string; repository?: string };
  /** What somebody has typed, for `text`. */
  text?: string;
  /** For `needs`: what the project gets. It has to do without the rest. */
  needs?: LoginGift[];
}

/**
 * Why a new login does not work: the server does not accept it, or it is right and does not open the repository. The
 * question is still open then.
 */
export type LoginProblem = 'refused' | 'hidden';

/** Adds something by hand, or replaces the one with the same place and name. */
export type NewLogin =
  | { kind: 'git' | 'registry'; site: string; repository?: string; name: string; secret: string }
  /** Without `secret`, a new key is made. Otherwise it is a private key as in `id_ed25519`, and maybe its passphrase. */
  | { kind: 'ssh'; name: string; secret?: string; passphrase?: string }
  /** With `isPublic`, it is only a setting, and all projects have it. */
  | { kind: 'variable'; name: string; secret: string; isPublic?: boolean }
  /** A file or folder of the host. It is there already, or comes later. */
  | { kind: 'file'; name: string };
