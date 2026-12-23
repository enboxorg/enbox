import type { ModuleDefinition, ModuleKeyAgreement, ModuleRuleSet, ModulesConfigureDescriptor, ModulesConfigureMessage } from '../../src/index.js';

import dexModuleDefinition from '../vectors/module-definitions/dex.json' with { type: 'json' };
import { Jws } from '../../src/utils/jws.js';
import { ModuleAction } from '../../src/types/modules-types.js';
import { ModulesConfigure } from '../../src/interfaces/modules-configure.js';
import { ModulesConfigureHandler } from '../../src/handlers/modules-configure.js';
import { TestDataGenerator } from '../utils/test-data-generator.js';
import { Time } from '../../src/utils/time.js';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  authoredModuleDefinitionsEqual,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  enforcedModuleDefinitionsEqual,
  getPublishableAncestorPath,
  Message,
  Modules,
} from '../../src/index.js';

describe('ModulesConfigure', () => {
  describe('parse()', () => {
    it('should throw the record nesting-depth error when the pre-schema walk sees over-deep structure', async () => {
      const definition = {
        published : true,
        module    : 'http://example.com',
        types     : {
          foo: {},
        },
        structure: { }
      };

      // create a record hierarchy with 11 levels of nesting
      let currentLevel: any = definition.structure;
      for (let i = 0; i < 11; i++) {
        currentLevel.foo = { };
        currentLevel = currentLevel.foo;
      }

      // we need to manually created an invalid module definition,
      // because the SDK `create()` method will not allow us to create an invalid definition
      const descriptor: ModulesConfigureDescriptor = {
        interface        : DwnInterfaceName.Modules,
        method           : DwnMethodName.Configure,
        messageTimestamp : Time.getCurrentTimestamp(),
        definition
      };

      const alice = await TestDataGenerator.generatePersona();
      const authorization = await Message.createAuthorization({
        descriptor,
        signer: Jws.createSigner(alice)
      });
      const message = { descriptor, authorization };

      const parsePromise = ModulesConfigure.parse(message);
      await expect(parsePromise).rejects.toThrow(DwnErrorCode.ModulesConfigureRecordNestingDepthExceeded);
    });

    it('should count empty record type names when enforcing the pre-schema nesting-depth guard', async () => {
      const definition = {
        published : true,
        module    : 'http://example.com',
        types     : {
          foo: {},
        },
        structure: { }
      };

      let currentLevel: any = definition.structure;
      for (let i = 0; i < 11; i++) {
        currentLevel[''] = { };
        currentLevel = currentLevel[''];
      }

      const descriptor: ModulesConfigureDescriptor = {
        interface        : DwnInterfaceName.Modules,
        method           : DwnMethodName.Configure,
        messageTimestamp : Time.getCurrentTimestamp(),
        definition
      };

      const alice = await TestDataGenerator.generatePersona();
      const authorization = await Message.createAuthorization({
        descriptor,
        signer: Jws.createSigner(alice)
      });
      const message = { descriptor, authorization };

      const parsePromise = ModulesConfigure.parse(message);
      await expect(parsePromise).rejects.toThrow(DwnErrorCode.ModulesConfigureRecordNestingDepthExceeded);
    });

    it('should throw the record nesting-depth error before walking over-deep encryption control paths', async () => {
      const definition = {
        published : true,
        module    : 'http://example.com',
        types     : {
          foo: {},
        },
        structure: { }
      };

      let currentLevel: any = definition.structure;
      for (let i = 0; i < 11; i++) {
        currentLevel.foo = { };
        currentLevel = currentLevel.foo;
      }
      currentLevel.$encryption = { };

      const descriptor: ModulesConfigureDescriptor = {
        interface        : DwnInterfaceName.Modules,
        method           : DwnMethodName.Configure,
        messageTimestamp : Time.getCurrentTimestamp(),
        definition
      };

      const alice = await TestDataGenerator.generatePersona();
      const authorization = await Message.createAuthorization({
        descriptor,
        signer: Jws.createSigner(alice)
      });
      const message = { descriptor, authorization };

      const parsePromise = ModulesConfigure.parse(message);
      await expect(parsePromise).rejects.toThrow(DwnErrorCode.ModulesConfigureRecordNestingDepthExceeded);
    });

    it('should throw the reserved encryption control error before JSON Schema validation', async () => {
      const definition = {
        published : true,
        module    : 'http://example.com',
        types     : {
          $encryption : {},
          message     : {},
        },
        structure: {
          message: {},
        },
      };

      const descriptor: ModulesConfigureDescriptor = {
        interface        : DwnInterfaceName.Modules,
        method           : DwnMethodName.Configure,
        messageTimestamp : Time.getCurrentTimestamp(),
        definition
      };

      const alice = await TestDataGenerator.generatePersona();
      const authorization = await Message.createAuthorization({
        descriptor,
        signer: Jws.createSigner(alice)
      });
      const message = { descriptor, authorization };

      const parsePromise = ModulesConfigure.parse(message);
      await expect(parsePromise).rejects.toThrow(DwnErrorCode.ModulesConfigureReservedEncryptionControlPath);
    });

    it('should reject a received definition that lets anyone create role assignments', async () => {
      const definition: ModuleDefinition = {
        published : true,
        module    : 'http://example.com',
        types     : {
          member: {},
        },
        structure: {
          member: {
            $role    : true,
            $actions : [{ who: 'anyone', can: [ModuleAction.Create] }],
          },
        },
      };
      const descriptor: ModulesConfigureDescriptor = {
        interface        : DwnInterfaceName.Modules,
        method           : DwnMethodName.Configure,
        messageTimestamp : Time.getCurrentTimestamp(),
        definition,
      };
      const alice = await TestDataGenerator.generatePersona();
      const authorization = await Message.createAuthorization({
        descriptor,
        signer: Jws.createSigner(alice),
      });

      await expect(ModulesConfigure.parse({ descriptor, authorization }))
        .rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidRoleIssuance);
    });

    it('should reject a received definition with a record-limited nested role path', async () => {
      const definition: ModuleDefinition = {
        published : true,
        module    : 'http://example.com',
        types     : {
          group  : {},
          member : {},
        },
        structure: {
          group: {
            member: {
              $recordLimit : { max: 1 },
              $role        : true,
            },
          },
        },
      };
      const descriptor: ModulesConfigureDescriptor = {
        interface        : DwnInterfaceName.Modules,
        method           : DwnMethodName.Configure,
        messageTimestamp : Time.getCurrentTimestamp(),
        definition,
      };
      const alice = await TestDataGenerator.generatePersona();
      const authorization = await Message.createAuthorization({
        descriptor,
        signer: Jws.createSigner(alice),
      });

      await expect(ModulesConfigure.parse({ descriptor, authorization }))
        .rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidRoleRecordLimit);
    });
  });

  describe('create()', () => {
    it('should use `messageTimestamp` as is if given', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const currentTime = Time.getCurrentTimestamp();
      const definition = { ...dexModuleDefinition };
      const modulesConfigure = await ModulesConfigure.create({
        messageTimestamp : currentTime,
        definition,
        signer           : Jws.createSigner(alice),
      });

      expect(modulesConfigure.message.descriptor.messageTimestamp).toBe(currentTime);
    });

    it('should include permissionGrantId in the descriptor when provided', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const grantId = 'grant-module-789';

      const definition = { ...dexModuleDefinition };
      const modulesConfigure = await ModulesConfigure.create({
        definition,
        signer            : Jws.createSigner(alice),
        permissionGrantId : grantId,
      });

      expect(modulesConfigure.message.descriptor.permissionGrantId).toBe(grantId);
    });

    it('should include permissionGrantId in indexes when provided', async () => {
      const alice = await TestDataGenerator.generatePersona();
      const permissionGrantId = await TestDataGenerator.randomCborSha256Cid();

      const definition = { ...dexModuleDefinition };
      const modulesConfigure = await ModulesConfigure.create({
        definition,
        signer: Jws.createSigner(alice),
        permissionGrantId,
      });

      const indexes = ModulesConfigureHandler.constructIndexes(modulesConfigure, true);
      expect(indexes.permissionGrantId).toBe(permissionGrantId);
    });

    it('should not include permissionGrantId in the descriptor when not provided', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const definition = { ...dexModuleDefinition };
      const modulesConfigure = await ModulesConfigure.create({
        definition,
        signer: Jws.createSigner(alice),
      });

      expect(modulesConfigure.message.descriptor.permissionGrantId).toBeUndefined();
    });

    it('should auto-normalize module URI', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const definition = { ...dexModuleDefinition, module: 'example.com/' };
      const options = {
        recipient  : alice.did,
        data       : TestDataGenerator.randomBytes(10),
        dataFormat : 'application/json',
        signer     : Jws.createSigner(alice),
        definition,
      };
      const modulesConfig = await ModulesConfigure.create(options);

      const message = modulesConfig.message as ModulesConfigureMessage;

      expect(message.descriptor.definition.module).toBe('http://example.com');
    });

    it('should auto-normalize schema URIs', async () => {
      const alice = await TestDataGenerator.generatePersona();

      const nonNormalizedDexModule = { ...dexModuleDefinition };
      nonNormalizedDexModule.types.ask.schema = 'ask';

      const options = {
        recipient  : alice.did,
        data       : TestDataGenerator.randomBytes(10),
        dataFormat : 'application/json',
        signer     : Jws.createSigner(alice),
        module     : 'example.com/',
        definition : nonNormalizedDexModule
      };
      const modulesConfig = await ModulesConfigure.create(options);

      const message = modulesConfig.message as ModulesConfigureMessage;
      expect(message.descriptor.definition.types.ask.schema).toBe('http://ask');
    });

    describe('module definition validations', () => {
      it('should allow ten nested records with a role marker on the deepest record', async () => {
        const definition: ModuleDefinition = {
          published : true,
          module    : 'http://example.com',
          types     : {},
          structure : { },
        };

        let currentLevel: ModuleRuleSet = definition.structure;
        for (let i = 1; i <= 10; i++) {
          const recordType = `level${i}`;
          definition.types[recordType] = { };
          currentLevel[recordType] = { };
          currentLevel = currentLevel[recordType] as ModuleRuleSet;
        }
        currentLevel.$role = true;

        const alice = await TestDataGenerator.generatePersona();

        const modulesConfigure = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        expect(modulesConfigure.message.descriptor.definition.module).toBe('http://example.com');
        expect(currentLevel.$role).toBe(true);
      });

      it('should reject module definitions with a reserved `$encryption` type', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            $encryption : {},
            message     : {},
          },
          structure: {
            message: { }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createPromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createPromise).rejects.toThrow(DwnErrorCode.ModulesConfigureReservedEncryptionControlPath);
      });

      it('should reject module definitions with a reserved root `$encryption` structure path', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            message: {},
          },
          structure: {
            $encryption : { },
            message     : { }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createPromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createPromise).rejects.toThrow(DwnErrorCode.ModulesConfigureReservedEncryptionControlPath);
      });

      it('should reject module definitions with a reserved nested `$encryption` structure path', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            thread  : {},
            message : {},
          },
          structure: {
            thread: {
              $encryption : { },
              message     : { },
            },
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createPromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createPromise).rejects.toThrow(DwnErrorCode.ModulesConfigureReservedEncryptionControlPath);
      });

      it('should not allow a record in module structure to reference a non-existent record type', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            record: {},
          },
          structure: {
            undeclaredRecord: { } // non-existent record type
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createPromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createPromise).rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidRuleSetRecordType);
      });

      it('should allow `role` property in an `action` to have module path to a role record.', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            rootRole    : {},
            firstLevel  : {},
            secondLevel : {}
          },
          structure: {
            rootRole: {
              $role       : true,
              secondLevel : {
                $actions: [{
                  role : 'rootRole', // valid because 'rootRole` has $role: true
                  can  : [ModuleAction.Create]
                }]
              }
            },
            firstLevel: {
              $actions: [{
                role : 'rootRole', // valid because 'rootRole` has $role: true
                can  : [ModuleAction.Create]
              }]
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const modulesConfigure = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        expect(modulesConfigure.message.descriptor.definition).toBeDefined();
      });

      it('should allow `role` property in an `action` that have module path to a role record.', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            thread      : {},
            participant : {},
            chat        : {}
          },
          structure: {
            thread: {
              participant: {
                $role: true,
              },
              chat: {
                $actions: [{
                  role : 'thread/participant', // valid because 'thread/participant` has $role: true
                  can  : [ModuleAction.Create]
                }]
              }
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const modulesConfigure = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        expect(modulesConfigure.message.descriptor.definition).toBeDefined();
      });

      for (const initialWriteAction of [ModuleAction.Create, ModuleAction.Squash]) {
        it(`should reject a role path that allows anyone to ${initialWriteAction} an initial role record`, async () => {
          const definition: ModuleDefinition = {
            published : true,
            module    : 'http://example.com',
            types     : {
              member: {},
            },
            structure: {
              member: {
                $role    : true,
                $actions : [{ who: 'anyone', can: [initialWriteAction] }],
                ...(initialWriteAction === ModuleAction.Squash && { $squash: true }),
              },
            },
          };

          const alice = await TestDataGenerator.generatePersona();

          await expect(ModulesConfigure.create({
            signer: Jws.createSigner(alice),
            definition,
          })).rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidRoleIssuance);
        });
      }

      it('should reject unsafe role issuance at a nested module path', async () => {
        const definition: ModuleDefinition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            member : {},
            thread : {},
          },
          structure: {
            thread: {
              member: {
                $role    : true,
                $actions : [{ who: 'anyone', can: [ModuleAction.Create] }],
              },
            },
          },
        };

        const alice = await TestDataGenerator.generatePersona();

        await expect(ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition,
        })).rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidRoleIssuance);
      });

      it('should reject a record limit on a root role path', async () => {
        const definition: ModuleDefinition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            member: {},
          },
          structure: {
            member: {
              $recordLimit : { max: 1 },
              $role        : true,
            },
          },
        };
        const alice = await TestDataGenerator.generatePersona();

        await expect(ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition,
        })).rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidRoleRecordLimit);
      });

      it('should allow anyone to read a role record assigned by an authorized issuer', async () => {
        const definition: ModuleDefinition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            member: {},
          },
          structure: {
            member: {
              $role    : true,
              $actions : [{ who: 'anyone', can: [ModuleAction.Read] }],
            },
          },
        };

        const alice = await TestDataGenerator.generatePersona();
        const modulesConfigure = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition,
        });

        expect(modulesConfigure.message.descriptor.definition).toBeDefined();
      });

      it('should allow a parent author to assign a contextual role', async () => {
        const definition: ModuleDefinition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            member : {},
            thread : {},
          },
          structure: {
            thread: {
              $actions : [{ who: 'anyone', can: [ModuleAction.Create] }],
              member   : {
                $role    : true,
                $actions : [{ who: 'author', of: 'thread', can: [ModuleAction.Create] }],
              },
            },
          },
        };

        const alice = await TestDataGenerator.generatePersona();
        const modulesConfigure = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition,
        });

        expect(modulesConfigure.message.descriptor.definition).toBeDefined();
      });

      it('should allow role rules whose role parent depth matches the rule path context depth', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            thread      : {},
            message     : {},
            participant : {},
          },
          structure: {
            thread: {
              message: {
                participant: {
                  $role: true,
                },
                $actions: [{
                  role : 'thread/message/participant',
                  can  : ['read']
                }]
              },
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const modulesConfigure = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        expect(modulesConfigure.message.descriptor.definition).toBeDefined();
      });

      it('rejects module definitions with `role` actions that contain invalid roles', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            foo : {},
            bar : {},
          },
          structure: {
            foo: {
              // $role: true // deliberated omitted
            },
            bar: {
              $actions: [{
                role : 'foo', // foo is not a role
                can  : ['read']
              }]
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createModulesConfigurePromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createModulesConfigurePromise)
          .rejects.toThrow(DwnErrorCode.ModulesConfigureRoleDoesNotExistAtGivenPath);
      });

      it('should reject role rules whose role parent is deeper than the rule path context', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            thread      : {},
            message     : {},
            participant : {},
          },
          structure: {
            thread: {
              message: {
                participant: {
                  $role: true,
                },
              },
              $actions: [{
                role : 'thread/message/participant',
                can  : ['read']
              }]
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createModulesConfigurePromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createModulesConfigurePromise)
          .rejects.toThrow(DwnErrorCode.ModulesConfigureRoleParentContextDepthExceeded);
      });

      it('should defer cross-module role parent depth to graph resolution', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          uses      : {
            roles: 'http://example.com/roles',
          },
          types: {
            message: {},
          },
          structure: {
            message: {
              $actions: [{
                role : 'roles:thread/message/participant',
                can  : ['read']
              }]
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createModulesConfigurePromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createModulesConfigurePromise)
          .resolves.toBeDefined();
      });

      it('rejects module definitions with actions that contain `of` and  `who` is `anyone`', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            message: {},
          },
          structure: {
            message: {
              $actions: [{
                who : 'anyone',
                of  : 'message', // Not allowed
                can : ['read']
              }]
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createModulesConfigurePromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createModulesConfigurePromise)
          .rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidActionOfNotAllowed);
      });

      it('rejects module definitions with actions that have direct-recipient-can rules with actions other than delete or update', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            message: {},
          },
          structure: {
            message: {
              $actions: [{
                who : 'recipient',
                can : ['read'] // not allowed, should be either delete or update
              }]
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createModulesConfigurePromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createModulesConfigurePromise)
          .rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidRecipientOfAction);
      });

      it('rejects module definitions with actions that don\'t contain `of` and  `who` is `author`', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            message: {},
          },
          structure: {
            message: {
              $actions: [{
                who : 'author',
                // of : 'message', // Intentionally missing
                can : ['read']
              }]
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createModulesConfigurePromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createModulesConfigurePromise)
          .rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidActionMissingOf);
      });

      it('allows `who`-based rules with `of` that have read action', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            message: {},
          },
          structure: {
            message: {
              $actions: [{
                who : 'recipient',
                of  : 'message',
                can : ['read']
              }]
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const result = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        expect(result).toBeDefined();
      });

      it('allows `who`-based rules with `of` that have read action alongside other actions', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            message: {},
          },
          structure: {
            message: {
              $actions: [{
                who : 'author',
                of  : 'message',
                can : ['create', 'read']
              }]
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const result = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        expect(result).toBeDefined();
      });

      it('allows $size min and max to be set on a module path', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            message: {},
          },
          structure: {
            message: {
              $size: {
                min : 1,
                max : 1000
              }
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const modulesConfigure = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        expect(modulesConfigure.message.descriptor.definition).toBeDefined();
      });

      it('allows $size max to be set on a module path (min defaults to 0)', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            message: {},
          },
          structure: {
            message: {
              $size: {
                max: 1000
              }
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const modulesConfigure = await ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        expect(modulesConfigure.message.descriptor.definition).toBeDefined();
      });

      it('rejects $size when max is less than min', async () => {
        const definition = {
          published : true,
          module    : 'http://example.com',
          types     : {
            message: {},
          },
          structure: {
            message: {
              $size: {
                min : 1000,
                max : 1
              }
            }
          }
        };

        const alice = await TestDataGenerator.generatePersona();

        const createModulesConfigurePromise = ModulesConfigure.create({
          signer: Jws.createSigner(alice),
          definition
        });

        await expect(createModulesConfigurePromise).rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidSize);
      });

      describe('encryptionRequired + anyone-can-read warning', () => {
        const capturedWarnings: string[] = [];
        let originalWarn: typeof console.warn;

        afterEach(() => {
          console.warn = originalWarn;
          capturedWarnings.length = 0;
        });

        it('should reject encryptionRequired: true when anyone can read at the same path', async () => {
          originalWarn = console.warn;
          console.warn = (...args: unknown[]): void => { capturedWarnings.push(String(args[0])); };

          const definition = {
            published : true,
            module    : 'http://example.com/encryption-warning',
            types     : {
              secret: {
                dataFormats        : ['application/json'],
                encryptionRequired : true,
              },
            },
            structure: {
              secret: {
                $actions: [
                  { who: 'anyone', can: ['read'] },
                ],
              },
            },
          };

          const alice = await TestDataGenerator.generatePersona();
          const encryptedDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            definition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          await expect(ModulesConfigure.create({
            signer     : Jws.createSigner(alice),
            definition : encryptedDefinition,
          })).rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidEncryptedAnyoneRead);
          expect(capturedWarnings).toHaveLength(0);
        });

        it('should reject nested types with encryptionRequired + anyone-can-read', async () => {
          originalWarn = console.warn;
          console.warn = (...args: unknown[]): void => { capturedWarnings.push(String(args[0])); };

          const definition = {
            published : true,
            module    : 'http://example.com/nested-warning',
            types     : {
              thread  : { dataFormats: ['application/json'] },
              message : {
                dataFormats        : ['application/json'],
                encryptionRequired : true,
              },
            },
            structure: {
              thread: {
                $actions : [{ who: 'anyone', can: ['create'] }],
                message  : {
                  $actions: [{ who: 'anyone', can: ['create', 'read'] }],
                },
              },
            },
          };

          const alice = await TestDataGenerator.generatePersona();
          const encryptedDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            definition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          await expect(ModulesConfigure.create({
            signer     : Jws.createSigner(alice),
            definition : encryptedDefinition,
          })).rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidEncryptedAnyoneRead);
          expect(capturedWarnings).toHaveLength(0);
        });

        it('should not warn when encryptionRequired is absent', async () => {
          originalWarn = console.warn;
          console.warn = (...args: unknown[]): void => { capturedWarnings.push(String(args[0])); };

          const definition = {
            published : true,
            module    : 'http://example.com/no-encryption',
            types     : {
              post: { dataFormats: ['application/json'] },
            },
            structure: {
              post: {
                $actions: [{ who: 'anyone', can: ['create', 'read'] }],
              },
            },
          };

          const alice = await TestDataGenerator.generatePersona();
          const encryptedDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            definition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );
          const result = await ModulesConfigure.create({
            signer     : Jws.createSigner(alice),
            definition : encryptedDefinition,
          });

          expect(result).toBeDefined();
          expect(capturedWarnings).toHaveLength(0);
        });

        it('should not warn when encryptionRequired is true but no anyone-can-read rule', async () => {
          originalWarn = console.warn;
          console.warn = (...args: unknown[]): void => { capturedWarnings.push(String(args[0])); };

          const definition = {
            published : true,
            module    : 'http://example.com/encryption-no-anyone',
            types     : {
              secret: {
                dataFormats        : ['application/json'],
                encryptionRequired : true,
              },
              participant: {
                dataFormats: ['application/json'],
              },
            },
            structure: {
              secret: {
                $actions: [
                  { who: 'author', of: 'secret', can: ['create', 'read'] },
                ],
                participant: {
                  $role    : true,
                  $actions : [
                    { who: 'author', of: 'secret', can: ['create', 'delete'] },
                  ],
                },
              },
            },
          };

          const alice = await TestDataGenerator.generatePersona();
          const encryptedDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            definition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );
          const result = await ModulesConfigure.create({
            signer     : Jws.createSigner(alice),
            definition : encryptedDefinition,
          });

          expect(result).toBeDefined();
          expect(capturedWarnings).toHaveLength(0);
        });

        it('should defer foreign encrypted read-role validation until the installed graph is available', async () => {
          originalWarn = console.warn;
          console.warn = (...args: unknown[]): void => { capturedWarnings.push(String(args[0])); };

          const definition = {
            published : true,
            module    : 'http://example.com/encrypted-cross-module-read',
            uses      : {
              roles: 'http://example.com/roles',
            },
            types: {
              secret: {
                dataFormats        : ['application/json'],
                encryptionRequired : true,
              },
            },
            structure: {
              secret: {
                $actions: [
                  { role: 'roles:member', can: ['read'] },
                ],
              },
            },
          };

          const alice = await TestDataGenerator.generatePersona();
          const encryptedDefinition = await Modules.deriveAndInjectPublicEncryptionKeys(
            definition, TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk)
          );

          await expect(ModulesConfigure.create({
            signer     : Jws.createSigner(alice),
            definition : encryptedDefinition,
          })).resolves.toBeDefined();
          expect(capturedWarnings).toHaveLength(0);
        });
      });

      describe('module metadata validation and equality', () => {
        const baseDefinition = (): ModuleDefinition => ({
          module    : 'https://example.com/modules/events/v1',
          published : true,
          types     : {
            event: { dataFormats: ['application/json'] },
          },
          structure: {
            event: {},
          },
        });

        it('should accept valid title, description, and multiline agentGuidance without mutating caller input', async () => {
          const alice = await TestDataGenerator.generatePersona();
          const input: ModuleDefinition = {
            ...baseDefinition(),
            metadata: {
              title         : 'Personal Events',
              description   : 'Schedules, venues, and reminders for personal events.',
              agentGuidance : 'Render calendar and map views.\n\t- Prefer stored coordinates before geocoding.\r\n- Allow quick creation.',
            },
          };

          const configured = await ModulesConfigure.create({
            signer     : Jws.createSigner(alice),
            definition : input,
          });
          const parsed = await ModulesConfigure.parse(configured.message);

          expect(parsed.message.descriptor.definition.metadata).toEqual(input.metadata);
          expect(parsed.message.descriptor.definition.metadata).not.toBe(input.metadata);
        });

        it('should strip undefined metadata properties cleanly before DAG-CBOR signing', async () => {
          const alice = await TestDataGenerator.generatePersona();
          const withUndefinedTopLevel: ModuleDefinition = {
            ...baseDefinition(),
            metadata: undefined,
          };
          const configuredNone = await ModulesConfigure.create({
            signer     : Jws.createSigner(alice),
            definition : withUndefinedTopLevel,
          });
          expect(Object.hasOwn(configuredNone.message.descriptor.definition, 'metadata')).toBe(false);

          const withUndefinedField: ModuleDefinition = {
            ...baseDefinition(),
            metadata: {
              title       : 'Events',
              description : undefined,
            },
          };
          const configuredPartial = await ModulesConfigure.create({
            signer     : Jws.createSigner(alice),
            definition : withUndefinedField,
          });
          expect(configuredPartial.message.descriptor.definition.metadata).toEqual({ title: 'Events' });
        });

        it('should reject empty, unknown-property, non-object, and over-length metadata via JSON Schema', async () => {
          const alice = await TestDataGenerator.generatePersona();
          const signer = Jws.createSigner(alice);

          await expect(ModulesConfigure.create({
            signer,
            definition: { ...baseDefinition(), metadata: {} },
          })).rejects.toThrow(DwnErrorCode.SchemaValidatorFailure);

          await expect(ModulesConfigure.create({
            signer,
            definition: { ...baseDefinition(), metadata: { title: 'Events', extra: 'nope' } as unknown as ModuleDefinition['metadata'] },
          })).rejects.toThrow(DwnErrorCode.SchemaValidatorAdditionalPropertyNotAllowed);

          await expect(ModulesConfigure.create({
            signer,
            definition: { ...baseDefinition(), metadata: 'not-an-object' as unknown as ModuleDefinition['metadata'] },
          })).rejects.toThrow(DwnErrorCode.SchemaValidatorFailure);

          for (const nonObject of [null, []]) {
            await expect(ModulesConfigure.create({
              signer,
              definition: { ...baseDefinition(), metadata: nonObject as unknown as ModuleDefinition['metadata'] },
            })).rejects.toThrow(DwnErrorCode.SchemaValidatorFailure);
          }

          // Own `__proto__` from parsed JSON must remain an own property and be rejected by additionalProperties: false.
          const protoPayload = JSON.parse('{"title":"Safe","__proto__":{"description":"Injected"}}');
          await expect(ModulesConfigure.create({
            signer,
            definition: { ...baseDefinition(), metadata: protoPayload },
          })).rejects.toThrow(DwnErrorCode.SchemaValidatorAdditionalPropertyNotAllowed);

          // All-undefined metadata must also fail direct validateModuleDefinition() without going through create().
          expect(() => ModulesConfigure.validateModuleDefinition({
            ...baseDefinition(),
            metadata: { title: undefined },
          })).toThrow(DwnErrorCode.ModulesConfigureInvalidMetadata);

          await expect(ModulesConfigure.create({
            signer,
            definition: { ...baseDefinition(), metadata: { title: 'a'.repeat(101) } },
          })).rejects.toThrow(DwnErrorCode.SchemaValidatorFailure);

          await expect(ModulesConfigure.create({
            signer,
            definition: { ...baseDefinition(), metadata: { title: '😀'.repeat(101) } },
          })).rejects.toThrow(DwnErrorCode.SchemaValidatorFailure);

          await expect(ModulesConfigure.create({
            signer,
            definition: { ...baseDefinition(), metadata: { description: 'a'.repeat(501) } },
          })).rejects.toThrow(DwnErrorCode.SchemaValidatorFailure);

          await expect(ModulesConfigure.create({
            signer,
            definition: { ...baseDefinition(), metadata: { agentGuidance: 'a'.repeat(4001) } },
          })).rejects.toThrow(DwnErrorCode.SchemaValidatorFailure);
        });

        it('should accept exact maximum Unicode code-point length bounds (100 / 500 / 4000)', async () => {
          const alice = await TestDataGenerator.generatePersona();
          const configured = await ModulesConfigure.create({
            signer     : Jws.createSigner(alice),
            definition : {
              ...baseDefinition(),
              metadata: {
                title         : '😀'.repeat(100),
                description   : 'd'.repeat(500),
                agentGuidance : 'g'.repeat(4000),
              },
            },
          });
          expect([...configured.message.descriptor.definition.metadata!.title!]).toHaveLength(100);
          expect(configured.message.descriptor.definition.metadata?.description).toHaveLength(500);
          expect(configured.message.descriptor.definition.metadata?.agentGuidance).toHaveLength(4000);
        });

        it('should reject whitespace-only metadata and disallowed control characters', async () => {
          const alice = await TestDataGenerator.generatePersona();
          const signer = Jws.createSigner(alice);

          for (const bad of [
            { title: '   ' },
            { description: '   ' },
            { agentGuidance: ' \n\t ' },
            { title: 'Line 1\nLine 2' },
            { title: 'Line 1\u2028Line 2' },
            { description: 'Line 1\nLine 2' },
            { description: 'Tab\there' },
            { agentGuidance: 'Bad\u0000NUL' },
            { agentGuidance: 'Bad\u001BESC' },
            { agentGuidance: 'Bad\u007FDEL' },
          ]) {
            await expect(ModulesConfigure.create({
              signer,
              definition: { ...baseDefinition(), metadata: bad },
            })).rejects.toThrow(DwnErrorCode.ModulesConfigureInvalidMetadata);
          }
        });

        it('should strip only top-level metadata in policy equality while preserving record types named "metadata"', async () => {
          const alice = await TestDataGenerator.generatePersona();
          const keyDeriver = TestDataGenerator.createModulePathKeyDeriver(alice.keyId, alice.encryptionKeyPair.privateJwk);

          const plainV1: ModuleDefinition = {
            module    : 'https://example.com/modules/media/v1',
            published : true,
            types     : {
              photo    : { dataFormats: ['image/png'], encryptionRequired: true },
              metadata : { dataFormats: ['application/json'] },
            },
            structure: {
              photo: {
                metadata: { $size: { max: 4096 } },
              },
            },
          };
          const withTopMeta: ModuleDefinition = {
            ...plainV1,
            metadata: { title: 'Media Library', description: 'Encrypted photos with metadata sidecars.' },
          };
          const withDifferentTopMeta: ModuleDefinition = {
            ...plainV1,
            metadata: { title: 'Photo Vault', agentGuidance: 'Display EXIF metadata alongside photos.' },
          };
          const withChangedNestedMetadataType: ModuleDefinition = {
            ...plainV1,
            structure: {
              photo: {
                metadata: { $size: { max: 8192 } },
              },
            },
          };

          const encryptedV1 = await Modules.deriveAndInjectPublicEncryptionKeys(plainV1, keyDeriver);
          const encryptedWithMeta = await Modules.deriveAndInjectPublicEncryptionKeys(withTopMeta, keyDeriver);

          // authoredModuleDefinitionsEqual ignores both encryption keys and top-level metadata
          expect(authoredModuleDefinitionsEqual(plainV1, withTopMeta)).toBe(true);
          expect(authoredModuleDefinitionsEqual(withTopMeta, withDifferentTopMeta)).toBe(true);
          expect(authoredModuleDefinitionsEqual(encryptedV1, withDifferentTopMeta)).toBe(true);
          // Nested record type named "metadata" IS part of policy and MUST NOT be stripped
          expect(authoredModuleDefinitionsEqual(plainV1, withChangedNestedMetadataType)).toBe(false);

          // enforcedModuleDefinitionsEqual ignores top-level metadata ONLY (preserves encryption keys)
          expect(enforcedModuleDefinitionsEqual(plainV1, withTopMeta)).toBe(true);
          expect(enforcedModuleDefinitionsEqual(encryptedV1, encryptedWithMeta)).toBe(true);
          expect(enforcedModuleDefinitionsEqual(plainV1, encryptedV1)).toBe(false);
          expect(enforcedModuleDefinitionsEqual(plainV1, withChangedNestedMetadataType)).toBe(false);

          // authoredModuleDefinitionsEqual(..., { includeMetadata: true }) ignores encryption keys ONLY (preserves top-level metadata)
          expect(authoredModuleDefinitionsEqual(plainV1, encryptedV1, { includeMetadata: true })).toBe(true);
          expect(authoredModuleDefinitionsEqual(withTopMeta, encryptedWithMeta, { includeMetadata: true })).toBe(true);
          expect(authoredModuleDefinitionsEqual(plainV1, withTopMeta, { includeMetadata: true })).toBe(false);
          expect(authoredModuleDefinitionsEqual(withTopMeta, withDifferentTopMeta, { includeMetadata: true })).toBe(false);
        });
      });

      describe('$publishable policy rules (single-root, same-module v1)', () => {
        const keyAgreement: ModuleKeyAgreement = { publicKeyJwk: { kty: 'OKP', crv: 'X25519', x: 'a'.repeat(43) } };

        it('accepts realistic single-root Enbox module shapes and resolves getPublishableAncestorPath', () => {
          const notebook: ModuleDefinition = {
            module    : 'https://example.com/modules/notebook',
            published : true,
            types     : {
              editor      : {},
              privateNote : { dataFormats: ['text/plain'], encryptionRequired: true },
              page        : { dataFormats: ['text/markdown'], encryptionRequired: true },
              delta       : { dataFormats: ['application/octet-stream'], encryptionRequired: true },
              attachment  : { dataFormats: ['image/png'], encryptionRequired: true },
            },
            structure: {
              editor      : { $role: true },
              privateNote : {},
              page        : {
                $publishable : true,
                $actions     : [{ role: 'editor', can: [ModuleAction.Read, ModuleAction.CoDelete] }],
                delta        : {
                  $publishable : 'inherit',
                  $actions     : [{ role: 'editor', can: [ModuleAction.Create, ModuleAction.Update, ModuleAction.Read] }],
                },
                attachment: {
                  $publishable : 'inherit',
                  $actions     : [{ who: 'recipient', of: 'page', can: [ModuleAction.Create] }],
                },
              },
            },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(notebook, { requireKeyAgreement: false })).not.toThrow();
          expect(getPublishableAncestorPath(notebook, 'page')).toBeUndefined();
          expect(getPublishableAncestorPath(notebook, 'privateNote')).toBeUndefined();
          expect(getPublishableAncestorPath(notebook, 'page/delta')).toBe('page');
          expect(getPublishableAncestorPath(notebook, 'page/attachment')).toBe('page');

          // 2-level inheritance (media-library: series -> episode -> annotation) + non-publishable workspace parent.
          const mediaLibrary: ModuleDefinition = {
            module    : 'https://example.com/modules/media-library',
            published : true,
            types     : {
              workspace  : { encryptionRequired: true },
              series     : { encryptionRequired: true },
              episode    : { encryptionRequired: true },
              annotation : { encryptionRequired: true },
              privateLog : { encryptionRequired: true },
            },
            structure: {
              workspace: {
                series: {
                  $publishable : true,
                  $actions     : [{ who: 'recipient', of: 'workspace', can: [ModuleAction.Read] }],
                  episode      : {
                    $publishable : 'inherit',
                    annotation   : {
                      $publishable : 'inherit',
                      $actions     : [{ who: 'recipient', of: 'workspace', can: [ModuleAction.Create] }],
                    },
                  },
                  privateLog: {},
                },
              },
            },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(mediaLibrary, { requireKeyAgreement: false })).not.toThrow();
          expect(getPublishableAncestorPath(mediaLibrary, 'workspace/series')).toBeUndefined();
          expect(getPublishableAncestorPath(mediaLibrary, 'workspace/series/episode')).toBe('workspace/series');
          expect(getPublishableAncestorPath(mediaLibrary, 'workspace/series/episode/annotation')).toBe('workspace/series');
          expect(getPublishableAncestorPath(mediaLibrary, 'workspace/series/privateLog/missing')).toBeUndefined();
          expect(getPublishableAncestorPath(mediaLibrary, 'nonexistent/child')).toBeUndefined();
        });

        it('rejects $publishable on plaintext paths, $role paths, $ref nodes, and descendants under $ref', () => {
          const plaintextDef: ModuleDefinition = {
            module    : 'https://example.com/publishable/plaintext',
            published : true,
            types     : { page: { dataFormats: ['text/plain'] } },
            structure : { page: { $publishable: true } },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(plaintextDef, { requireKeyAgreement: false }))
            .toThrow(DwnErrorCode.ModulesConfigureInvalidPublishableRequiresEncryption);

          const roleDef: ModuleDefinition = {
            module        : 'https://example.com/publishable/role',
            published     : true,
            $keyAgreement : keyAgreement,
            types         : { editor: { encryptionRequired: true } },
            structure     : { editor: { $role: true, $publishable: true, $keyAgreement: keyAgreement } },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(roleDef, { requireKeyAgreement: false }))
            .toThrow(DwnErrorCode.ModulesConfigureInvalidPublishableRole);

          const refNodeDef: ModuleDefinition = {
            module    : 'https://example.com/publishable/ref-node',
            published : true,
            uses      : { base: 'https://example.com/publishable/base' },
            types     : { child: { encryptionRequired: true } },
            structure : { page: { $ref: 'base:page', $publishable: true, child: {} } },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(refNodeDef, { requireKeyAgreement: false }))
            .toThrow(DwnErrorCode.ModulesConfigureInvalidRefNodeHasDirectives);

          const refChildTrueDef: ModuleDefinition = {
            module    : 'https://example.com/publishable/ref-child-true',
            published : true,
            uses      : { base: 'https://example.com/publishable/base' },
            types     : { child: { encryptionRequired: true } },
            structure : { page: { $ref: 'base:page', child: { $publishable: true } } },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(refChildTrueDef, { requireKeyAgreement: false }))
            .toThrow(DwnErrorCode.ModulesConfigureInvalidRefModulePath);

          const refChildInheritDef: ModuleDefinition = {
            module    : 'https://example.com/publishable/ref-child-inherit',
            published : true,
            uses      : { base: 'https://example.com/publishable/base' },
            types     : { child: { encryptionRequired: true } },
            structure : { page: { $ref: 'base:page', child: { $publishable: 'inherit' } } },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(refChildInheritDef, { requireKeyAgreement: false }))
            .toThrow(DwnErrorCode.ModulesConfigureInvalidPublishableInheritWithoutAncestor);
          expect(getPublishableAncestorPath(refChildInheritDef, 'page/child')).toBeUndefined();
        });

        it('rejects nested $publishable: true and orphan $publishable: inherit paths', () => {
          const nestedDirect: ModuleDefinition = {
            module    : 'https://example.com/publishable/nested-direct',
            published : true,
            types     : {
              workspace : { encryptionRequired: true },
              page      : { encryptionRequired: true },
            },
            structure: {
              workspace: { $publishable: true, page: { $publishable: true } },
            },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(nestedDirect, { requireKeyAgreement: false }))
            .toThrow(DwnErrorCode.ModulesConfigureInvalidPublishableNested);

          const nestedAcrossGap: ModuleDefinition = {
            module    : 'https://example.com/publishable/nested-gap',
            published : true,
            types     : {
              workspace : { encryptionRequired: true },
              section   : { encryptionRequired: true },
              page      : { encryptionRequired: true },
            },
            structure: {
              workspace: { $publishable: true, section: { page: { $publishable: true } } },
            },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(nestedAcrossGap, { requireKeyAgreement: false }))
            .toThrow(DwnErrorCode.ModulesConfigureInvalidPublishableNested);

          const rootInherit: ModuleDefinition = {
            module    : 'https://example.com/publishable/root-inherit',
            published : true,
            types     : { page: { encryptionRequired: true } },
            structure : { page: { $publishable: 'inherit' } },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(rootInherit, { requireKeyAgreement: false }))
            .toThrow(DwnErrorCode.ModulesConfigureInvalidPublishableInheritWithoutAncestor);

          const gapInherit: ModuleDefinition = {
            module    : 'https://example.com/publishable/gap-inherit',
            published : true,
            types     : {
              page    : { encryptionRequired: true },
              section : { encryptionRequired: true },
              delta   : { encryptionRequired: true },
            },
            structure: {
              page: { $publishable: true, section: { delta: { $publishable: 'inherit' } } },
            },
          };
          expect(() => ModulesConfigure.validateModuleDefinition(gapInherit, { requireKeyAgreement: false }))
            .toThrow(DwnErrorCode.ModulesConfigureInvalidPublishableInheritWithoutAncestor);
        });

        it('rejects non-owner write actions on $publishable: true and inherit writers lacking ancestor read', () => {
          for (const actions of [
            [{ who: 'anyone', can: [ModuleAction.Create] }],
            [{ role: 'editor', can: [ModuleAction.Create, ModuleAction.Update] }],
            [{ role: 'editor', can: [ModuleAction.CoUpdate] }],
            [{ role: 'editor', can: [ModuleAction.Squash] }],
          ] as Array<ModuleRuleSet['$actions']>) {
            const def: ModuleDefinition = {
              module    : 'https://example.com/publishable/non-owner-write',
              published : true,
              types     : { editor: {}, page: { encryptionRequired: true } },
              structure : { editor: { $role: true }, page: { $publishable: true, $actions: actions } },
            };
            expect(() => ModulesConfigure.validateModuleDefinition(def, { requireKeyAgreement: false }))
              .toThrow(DwnErrorCode.ModulesConfigureInvalidPublishableNonOwnerWrite);
          }

          for (const childActions of [
            [{ who: 'anyone', can: [ModuleAction.Create] }],
            [{ who: 'recipient', can: [ModuleAction.CoUpdate] }],
            [{ role: 'editor', can: [ModuleAction.Create] }],
            [{ who: 'recipient', of: 'workspace', can: [ModuleAction.Create] }],
          ] as Array<ModuleRuleSet['$actions']>) {
            const def: ModuleDefinition = {
              module    : 'https://example.com/publishable/missing-parent-read',
              published : true,
              types     : {
                editor    : {},
                workspace : { encryptionRequired: true },
                page      : { encryptionRequired: true },
                delta     : { encryptionRequired: true },
              },
              structure: {
                editor    : { $role: true },
                workspace : {
                  page: {
                    $publishable : true,
                    delta        : { $publishable: 'inherit', $actions: childActions },
                  },
                },
              },
            };
            expect(() => ModulesConfigure.validateModuleDefinition(def, { requireKeyAgreement: false }))
              .toThrow(DwnErrorCode.ModulesConfigureInvalidPublishableWriterMissingParentRead);
          }
        });
      });
    });
  });
});
