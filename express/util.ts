import { Response } from "express";
import { map, objFilter } from "ts-functional";
import { Func, Index } from "ts-functional/dist/types";
import { NewObj, Query, QueryArrayValue, QuerySingleValue, QueryValue } from "../../core-shared/express/types";
import { database } from "../database";
import { error409, error500 } from "./errors";

const db = database();

export const addCors = (response:Response) => {
    response.append('Access-Control-Allow-Origin', "*");
    response.append('Access-Control-Allow-Credentials', "true");
}

export const parseNestedQuery = (query:any) => Object.keys(query)
    .map((q:string):[string, string[]] => [q, q.replace(/\]/g, "").split("[")])
    .reduce((all:any, [key, q]:[string, string[]]) => {
        let curObj = all;
        const lastParam:string = q.pop() as string;
        q.forEach(p => {
            if(typeof curObj[p] === 'undefined') {curObj[p] = {};}
            curObj = curObj[p];
        });
        curObj[lastParam] = query[key].length > 1 ? query[key] : query[key][0];
        return all;
    }, {});

export const transform = <T, R>(obj:T) => obj as unknown as R;

const fieldRegistry:Index<Index<string[]>> = {};
export const FieldRegistry = {
    register: (entity: string, fields: {create: string[], update: string[]}) => {
        if(typeof fieldRegistry[entity] === 'undefined') {fieldRegistry[entity] = {create: [], update: []};}
        fieldRegistry[entity].create = fieldRegistry[entity].create.concat(fields.create);
        fieldRegistry[entity].update = fieldRegistry[entity].update.concat(fields.update);
    },
    filterCreate: (entity: string) => (obj: any): any => {
        console.log("Filtering create: ", entity, obj);
        return objFilter(
            (_: any, key: string) => fieldRegistry[entity].create.includes(key)
        )(obj);
    },
    filterUpdate: <Entity extends {id: string}>(entity: string) => (obj: Partial<Entity>): Partial<Entity> => {
        console.log("Filtering update: ", entity, obj);
        return objFilter(
            (_: any, key: string) => fieldRegistry[entity].update.includes(key)
        )(obj) as Partial<Entity>;
    }
}

export const create = <
    Entity extends {id: string},
    NewEntity = NewObj<Entity>,
    ReturnedEntity = Entity,
>(
    table:string, nameField:string,
    beforeCreate:(obj: NewEntity) => NewObj<Entity> | Promise<NewObj<Entity>> = transform as any,
    afterLoad:Func<Entity, ReturnedEntity> = transform,
    afterCreate:Func<Entity, void> = () => {},
) => async (newObj: NewEntity): Promise<ReturnedEntity> => {
    try {
        const filtered = FieldRegistry.filterCreate(table)(newObj);
        const insertData = await beforeCreate(filtered);
        const [insertedObj] = await db
            .insert(insertData, "*")
            .into(table);
        await afterCreate(insertedObj);
        return afterLoad(insertedObj);
    } catch (e: any) {
        if (e.code === '23505') { // Assuming PostgreSQL unique violation error code
            const existingRecord = await db
                .select('*')
                .from(table)
                .where({ [nameField]: (newObj as any)[nameField] })
                .first();
            return existingRecord ? afterLoad(existingRecord) : undefined as any;
        } else {
            throw e;
        }
    }
};

export const search = <T, R = T>(table:string, orderField: string, afterLoad:Func<T, R> = transform) =>
    ({offset, perPage, ...query}: Query = {} as Query):Promise<R[]> => {
        const whereIn:Index<QueryArrayValue> = objFilter(
            (value:QueryValue, key:string) => typeof value === 'object'
        )(query) as Index<QueryArrayValue>;

        const where:Index<QuerySingleValue> = objFilter(
            (value:QueryValue) => typeof value !== 'object' && typeof value !== 'undefined'
        )(query) as Index<QuerySingleValue>;

        const stmt = db
            .select("*")
            .from(table)
            .where(where);
            
        Object.keys(whereIn).forEach(key => {
            stmt.whereIn(key, whereIn[key]);
        });

        return stmt.orderBy(orderField)
            .offset(offset || 0)
            .limit(perPage || 999999)
            .then(map(afterLoad));
    }

export const loadById = <T, R = T>(table:string, afterLoad:Func<T, R> = transform) => (id:string):Promise<R> => db
    .select("*")
    .from(table)
    .where({ id })
    .first()
    .then(r => r ? afterLoad(r) : undefined as any);

export const loadBy = <T, R = T>(field:string, table:string, afterLoad:Func<T, R> = transform) => (value:any):Promise<R> => db
    .select("*")
    .from(table)
    .where({ [field]:value })
    .first()
    .then(r => r ? afterLoad(r) : undefined as any);

export const loadByInsensitive = <T, R = T>(field:string, table:string, afterLoad:Func<T, R> = transform) => (value:string):Promise<R> => {
    const stmt = db
        .select("*")
        .from(table)
        .whereRaw(`LOWER("${field}") = LOWER(?)`, value);
    console.log(stmt.toSQL());
    return stmt
        .first()
        .then(r => r ? afterLoad(r) : undefined as any);
}

export const update = <
    Entity extends {id: string},
    EntityUpdate = Partial<Entity>,
    ReturnedEntity = Entity,
>(
    table:string,
    beforeUpdate:(obj: EntityUpdate) => Partial<Entity> | Promise<Partial<Entity>> = transform as any,
    afterLoad: Func<Entity, ReturnedEntity> = transform,
) => async (id:string, updated:EntityUpdate):Promise<ReturnedEntity> => {
    const filtered = FieldRegistry.filterUpdate<Entity>(table)(updated as Partial<Entity>);

    // Log a console warning if disallowed fields are removed
    const disallowedFields = Object.keys(updated as any).filter(key => !(filtered as any)[key]);
    if (disallowedFields.length > 0) {
        console.warn(`[${table}] Removed fields: ${disallowedFields.join(", ")}`);
    }

    // Don't update if no fields are allowed
    if (Object.keys(filtered).length === 0) {
        return loadById<Entity, ReturnedEntity>(table, afterLoad)(id);
    }

    const updateData = await beforeUpdate(filtered as EntityUpdate);

    return db
        .update(updateData)
        .into(table)
        .where({ id })
        .then(() => loadById<Entity, ReturnedEntity>(table, afterLoad)(id));
}

export const remove = <Entity extends {id: string}>(
    table:string,
    beforeRemove:Func<Entity, Promise<any>> = () => Promise.resolve(),
    afterRemove:Func<Entity, Promise<any>> = () => Promise.resolve(),
) => async (id:string):Promise<any> => {
    const entity = await loadById<Entity>(table)(id);
    await beforeRemove(entity);
    await db.delete().from(table).where({ id });
    await afterRemove(entity);
}

export const mapKeys = (f:Func<string, string>) => (obj:Index<any>):Index<any> => Object.keys(obj).reduce(
    (all:Index<any>, key:string) => {
        all[f(key)] = obj[key];
        return all;
    },
    {}
);

export const reorder = async <T extends {id: string, order: number}>(table:string, entityId: string, newIndexStr: string, where?:Index<any>, sortField:string = "order", parentField?: string) => {
    const newIndex:number = parseInt(newIndexStr);
    
    if (where) {
        if (parentField && where[parentField]) {
            let currentParentCheck = where[parentField];
            while (currentParentCheck && currentParentCheck !== 'null') {
                if (currentParentCheck === entityId) {
                    throw error409("Cannot move an entity inside itself or its descendants.");
                }
                const parentEntity = await db(table).where({ id: currentParentCheck }).first();
                currentParentCheck = parentEntity ? parentEntity[parentField] : null;
            }
        }

        // Enforce entity is in the target group before sorting
        const currentEntity = await db(table).where({ id: entityId }).first();
        if (!currentEntity) {
            throw error500(`Entity with id ${entityId} not found in table ${table}`);
        }
        const needsMove = Object.keys(where).some(key => currentEntity[key] !== where[key]);
        if (needsMove) {
            await db(table).update({ ...where, [sortField]: 999999 }).where({ id: entityId });
        }
    }

    // Get all items that match the where clause
    const items:T[] = await db(table).where(where || {}).orderBy(sortField);

    // Find the index of the entity to reorder
    const oldIndex = items.findIndex(item => item.id === entityId);

    // If the entity is not found, throw an error
    if(oldIndex === -1) {
        throw error500(`Entity with id ${entityId} not found in table ${table}`);
    }

    // If the entity is already in the correct position, return
    if(oldIndex === newIndex) {
        return Promise.resolve();
    }

    // Reorder the items
    const reordered = oldIndex < newIndex
        ? [
            ...items.slice(0, oldIndex),
            ...items.slice(oldIndex + 1, newIndex + 1),
            items[oldIndex],
            ...items.slice(newIndex + 1),
        ]
        : [
            ...items.slice(0, newIndex),
            items[oldIndex],
            ...items.slice(newIndex, oldIndex),
            ...items.slice(oldIndex + 1),
        ];

    // Update the order of the items in the database
    await Promise.all(reordered.map((item, order) => db(table).update({ [sortField]: order }).where({ id: item.id })));
}