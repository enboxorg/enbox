import type { MessageInterface } from '../types/message-interface.js';
import type { GenericMessage, GenericSignaturePayload } from '../types/message-types.js';

import { Jws } from '../utils/jws.js';
import { Message } from './message.js';

/**
 * An abstract implementation of the `MessageInterface` interface.
 */
export abstract class AbstractMessage<
  M extends GenericMessage,
  S extends GenericSignaturePayload = GenericSignaturePayload
> implements MessageInterface<M> {
  private readonly _message: M;
  public get message(): M {
    return this._message;
  }

  private readonly _signer: string | undefined;
  public get signer(): string | undefined {
    return this._signer;
  }

  private readonly _author: string | undefined;
  public get author(): string | undefined {
    return this._author;
  }

  private readonly _signaturePayload: S | undefined;
  public get signaturePayload(): S | undefined {
    return this._signaturePayload;
  }

  /**
   * If this message is signed by an author-delegate.
   */
  public get isSignedByAuthorDelegate(): boolean {
    return Message.isSignedByAuthorDelegate(this._message);
  }

  protected constructor(message: M) {
    this._message = message;

    if (message.authorization !== undefined) {
      this._signer = Message.getSigner(message);

      // if the message authorization contains author delegated grant, the author would be the grantor of the grant
      // else the author would be the signer of the message
      if (message.authorization.authorDelegatedGrant === undefined) {
        this._author = this._signer;
      } else {
        this._author = Message.getSigner(message.authorization.authorDelegatedGrant);
      }

      this._signaturePayload = Jws.decodePlainObjectPayload(message.authorization.signature);
    }
  }

  /**
   * Called by `JSON.stringify(...)` automatically.
   */
  toJSON(): M {
    return this.message;
  }
}