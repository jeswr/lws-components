import type { AttributeValue, DynamoDBClient, QueryCommandOutput } from '@aws-sdk/client-dynamodb';
import {
  ConditionalCheckFailedException, DeleteItemCommand, GetItemCommand, PutItemCommand, QueryCommand,
} from '@aws-sdk/client-dynamodb';
import type { Table } from '@lws-components/gateway';

/** Returns whether the condition of a write was met. */
async function conditional(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error: unknown) {
    if (error instanceof ConditionalCheckFailedException) {
      return false;
    }
    throw error;
  }
}

/** A table with the string keys `partition` and `key`. Values are JSON text, so their shape does not matter. */
export function createDynamoTable(client: DynamoDBClient, tableName: string): Table {
  const keys = (partition: string, key: string) => ({ partition: { S: partition }, key: { S: key }});
  const item = (partition: string, key: string, value: unknown) => ({
    TableName: tableName, Item: { ...keys(partition, key), value: { S: JSON.stringify(value) }},
  });
  return {
    put: async(partition, key, value): Promise<void> => {
      await client.send(new PutItemCommand(item(partition, key, value)));
    },
    create: async(partition, key, value): Promise<boolean> => conditional(async() => client.send(new PutItemCommand({
      ...item(partition, key, value),
      ConditionExpression: 'attribute_not_exists(#key)',
      ExpressionAttributeNames: { '#key': 'key' },
    }))),
    swap: async(partition, key, previous, next): Promise<boolean> => {
      const condition = {
        ConditionExpression: '#value = :previous',
        ExpressionAttributeNames: { '#value': 'value' },
        ExpressionAttributeValues: { ':previous': { S: JSON.stringify(previous) }},
      };
      return conditional(async() => next === undefined ?
        client.send(new DeleteItemCommand({ TableName: tableName, Key: keys(partition, key), ...condition })) :
        client.send(new PutItemCommand({ ...item(partition, key, next), ...condition })));
    },
    get: async(partition, key): Promise<unknown> => {
      const { Item } = await client.send(new GetItemCommand({
        TableName: tableName, Key: keys(partition, key), ConsistentRead: true,
      }));
      return Item && JSON.parse(Item.value!.S!);
    },
    list: async(partition) => {
      const entries: { key: string; value: unknown }[] = [];
      let start: Record<string, AttributeValue> | undefined;
      do {
        const page: QueryCommandOutput = await client.send(new QueryCommand({
          TableName: tableName,
          ConsistentRead: true,
          KeyConditionExpression: '#partition = :partition',
          ExpressionAttributeNames: { '#partition': 'partition' },
          ExpressionAttributeValues: { ':partition': { S: partition }},
          ExclusiveStartKey: start,
        }));
        entries.push(...(page.Items ?? []).map((entry) =>
          ({ key: entry.key!.S!, value: JSON.parse(entry.value!.S!) as unknown })));
        start = page.LastEvaluatedKey;
      } while (start);
      return entries;
    },
    delete: async(partition, key): Promise<void> => {
      await client.send(new DeleteItemCommand({ TableName: tableName, Key: keys(partition, key) }));
    },
  };
}
