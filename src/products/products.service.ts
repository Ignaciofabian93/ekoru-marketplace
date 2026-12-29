import {
  Injectable,
  Logger,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { NotFoundError } from '../common/exceptions';
import { PrismaService } from '../prisma/prisma.service';
import { assertAdminCan } from '../common/admin-access';
import { assertMarketplaceSeller } from '../common/marketplace-seller';
import { ImageProcessorClient } from './image-processor.client';
import { Prisma } from '@prisma/client';
import {
  ProductFilterInput,
  ProductSortInput,
  AddProductInput,
  UpdateProductInput,
} from './dto/product.input';

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly imageProcessor: ImageProcessorClient,
  ) {}

  /**
   * The listing's owner may act on it. Anyone else needs an admin token with
   * MANAGE_PRODUCTS (MKT-1): a bare admin token, such as a BUSINESS admin's,
   * no longer bypasses the ownership check.
   */
  private async assertOwnerOrProductAdmin(
    ownerId: string,
    sellerId: string | undefined,
    adminId: string | undefined,
    message: string,
  ): Promise<void> {
    if (sellerId && ownerId === sellerId) return;
    if (!adminId) throw new ForbiddenException(message);
    await assertAdminCan(this.prisma, adminId, 'MANAGE_PRODUCTS');
  }

  /**
   * A single product by ID, or null when the row doesn't exist. Soft-deleted
   * rows are returned: deals, orders and chats keep pointing at them, and the
   * federation reference resolver must not fail a whole list over one missing
   * row (MKT-3).
   */
  async findProductById(id: number) {
    return this.prisma.product.findUnique({
      where: { id },
      include: {
        productCategory: {
          include: {
            productCategoryTranslation: true,
            departmentCategory: {
              include: {
                departmentCategoryTranslation: true,
                department: {
                  include: {
                    translations: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  /**
   * Batch lookup by ids — used by the transactions subgraph at checkout to read
   * canonical prices/sellers (never trusting client-supplied amounts). Returns
   * whatever exists (soft-deleted rows excluded); callers detect missing ids by
   * comparing lengths, and read `isActive` to reject unavailable listings.
   */
  async getProductsByIds(ids: number[]) {
    if (ids.length === 0) return [];
    return this.prisma.product.findMany({
      where: { id: { in: ids }, deletedAt: null },
    });
  }

  /**
   * Reservation control for the P2P deal flow (called by the transactions
   * subgraph). `sold` retires the item from sale; otherwise `reservedUntil`
   * holds it (a value in the future hides it from listings) or clears it (null).
   */
  async setProductAvailability(
    ids: number[],
    opts: {
      reservedUntil?: Date | null;
      sold?: boolean;
      soldVia?: string | null;
    },
  ): Promise<boolean> {
    if (ids.length === 0) return true;
    // Sold items keep isActive=true and are marked via soldAt — that way the
    // profile can tell "sold" apart from a deactivated "draft". Listings exclude
    // soldAt (buildWhereClause), so they still leave the marketplace.
    const data = opts.sold
      ? {
          soldAt: new Date(),
          soldVia: opts.soldVia ?? null,
          reservedUntil: null,
        }
      : { reservedUntil: opts.reservedUntil ?? null };
    await this.prisma.product.updateMany({ where: { id: { in: ids } }, data });
    return true;
  }

  /**
   * Soft-deletes products sold more than `olderThanDays` ago and frees their
   * stored images — the profile keeps a sold item ~a week, then it's cleaned
   * up. Called periodically by the transactions P2P sweep (marketplace has no
   * scheduler of its own).
   *
   * Images are deleted here rather than at sale time on purpose: the seller's
   * profile still shows the sold item during that retention week, and removing
   * the objects earlier would leave it displaying broken images.
   *
   * The environmental impact of these products was snapshotted into
   * `SellerImpactRecord` when the deal completed, so nothing of lasting value
   * is lost — that is what makes freeing the storage safe.
   *
   * Object deletion is best-effort: `images[]` is cleared regardless, since a
   * key we failed to delete is an orphaned object, not a reason to keep
   * pointing at it forever.
   */
  async purgeSoldProducts(olderThanDays: number): Promise<number> {
    const cutoff = new Date(Date.now() - olderThanDays * 86_400_000);

    const due = await this.prisma.product.findMany({
      where: { soldAt: { lt: cutoff }, deletedAt: null },
      select: { id: true, images: true },
    });
    if (due.length === 0) return 0;

    const keys = due.flatMap((product) => product.images ?? []);
    const deletedObjects = await this.imageProcessor.deleteMany(keys);

    const res = await this.prisma.product.updateMany({
      where: { id: { in: due.map((p) => p.id) } },
      data: { deletedAt: new Date(), images: [] },
    });

    this.logger.log(
      `Purged ${res.count} sold product(s); freed ${deletedObjects}/${keys.length} image object(s)`,
    );
    return res.count;
  }

  /**
   * Get all products with pagination and filters
   */
  async getProducts({
    page,
    pageSize,
    filter,
    sort,
    excludeSellerId,
  }: {
    page: number;
    pageSize: number;
    filter?: ProductFilterInput;
    sort?: ProductSortInput;
    excludeSellerId?: string;
  }) {
    const skip = (page - 1) * pageSize;
    const where = await this.listingWhere(filter, excludeSellerId);
    const orderBy = this.buildOrderBy(sort);

    const [products, totalCount] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy,
        skip,
        take: pageSize,
        include: {
          productCategory: true,
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Get products by seller ID
   */
  async getProductsBySeller({
    sellerId,
    page,
    pageSize,
    filter,
    sort,
    ownerView,
  }: {
    sellerId: string;
    page: number;
    pageSize: number;
    filter?: ProductFilterInput;
    sort?: ProductSortInput;
    ownerView?: boolean;
  }) {
    const skip = (page - 1) * pageSize;
    // Owner sees their whole (non-deleted) storefront so the profile can split
    // it into active / drafts / sold; the public only sees available listings.
    const where: Prisma.ProductWhereInput = ownerView
      ? { sellerId, deletedAt: null }
      : { ...this.buildWhereClause(filter), sellerId };
    const orderBy = this.buildOrderBy(sort);

    const [products, totalCount] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy,
        skip,
        take: pageSize,
        include: {
          productCategory: true,
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Get products by Product Category ID
   * Returns only products in this specific category (e.g., only speakers)
   */
  async getProductsByCategory({
    productCategoryId,
    page,
    pageSize,
    filter,
    sort,
    excludeSellerId,
  }: {
    productCategoryId: number;
    page: number;
    pageSize: number;
    filter?: ProductFilterInput;
    sort?: ProductSortInput;
    excludeSellerId?: string;
  }) {
    const skip = (page - 1) * pageSize;
    const where = {
      ...(await this.listingWhere(filter, excludeSellerId)),
      productCategoryId,
    };
    const orderBy = this.buildOrderBy(sort);

    const [products, totalCount] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy,
        skip,
        take: pageSize,
        include: {
          productCategory: true,
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Get products by Department Category ID
   * Returns all products from all product categories under this department category
   * Example: "Audio" → speakers, microphones, cables, etc.
   */
  async getProductsByDepartmentCategory({
    departmentCategoryId,
    page,
    pageSize,
    filter,
    sort,
    excludeSellerId,
  }: {
    departmentCategoryId: number;
    page: number;
    pageSize: number;
    filter?: ProductFilterInput;
    sort?: ProductSortInput;
    excludeSellerId?: string;
  }) {
    // First, get all product category IDs under this department category
    const productCategories = await this.prisma.productCategory.findMany({
      where: {
        departmentCategoryId,
        isActive: true,
      },
      select: {
        id: true,
      },
    });

    const productCategoryIds = productCategories.map((pc) => pc.id);

    if (productCategoryIds.length === 0) {
      return this.createPaginatedResponse([], 0, page, pageSize);
    }

    const skip = (page - 1) * pageSize;
    const where = {
      ...(await this.listingWhere(filter, excludeSellerId)),
      productCategoryId: {
        in: productCategoryIds,
      },
    };
    const orderBy = this.buildOrderBy(sort);

    const [products, totalCount] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy,
        skip,
        take: pageSize,
        include: {
          productCategory: true,
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Get products by Department ID
   * Returns all products from all categories under this department
   * Example: "Technology" → all products from audio, TV, home tech, etc.
   */
  async getProductsByDepartment({
    departmentId,
    page,
    pageSize,
    filter,
    sort,
    excludeSellerId,
  }: {
    departmentId: number;
    page: number;
    pageSize: number;
    filter?: ProductFilterInput;
    sort?: ProductSortInput;
    excludeSellerId?: string;
  }) {
    // First, get all department category IDs under this department
    const departmentCategories = await this.prisma.departmentCategory.findMany({
      where: {
        departmentId,
        isActive: true,
      },
      select: {
        id: true,
      },
    });

    const departmentCategoryIds = departmentCategories.map((dc) => dc.id);

    if (departmentCategoryIds.length === 0) {
      return this.createPaginatedResponse([], 0, page, pageSize);
    }

    // Then, get all product category IDs under these department categories
    const productCategories = await this.prisma.productCategory.findMany({
      where: {
        departmentCategoryId: {
          in: departmentCategoryIds,
        },
        isActive: true,
      },
      select: {
        id: true,
      },
    });

    const productCategoryIds = productCategories.map((pc) => pc.id);

    if (productCategoryIds.length === 0) {
      return this.createPaginatedResponse([], 0, page, pageSize);
    }

    const skip = (page - 1) * pageSize;
    const where = {
      ...(await this.listingWhere(filter, excludeSellerId)),
      productCategoryId: {
        in: productCategoryIds,
      },
    };
    const orderBy = this.buildOrderBy(sort);

    const [products, totalCount] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy,
        skip,
        take: pageSize,
        include: {
          productCategory: true,
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Get exchangeable products
   */
  async getExchangeableProducts({
    page,
    pageSize,
    filter,
    sort,
    excludeSellerId,
  }: {
    page: number;
    pageSize: number;
    filter?: ProductFilterInput;
    sort?: ProductSortInput;
    excludeSellerId?: string;
  }) {
    const skip = (page - 1) * pageSize;
    const where = {
      ...(await this.listingWhere(filter, excludeSellerId)),
      isExchangeable: true,
    };
    const orderBy = this.buildOrderBy(sort);

    const [products, totalCount] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy,
        skip,
        take: pageSize,
        include: {
          productCategory: {
            include: {
              materials: {
                include: {
                  material: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.product.count({ where }),
    ]);
    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Add a new product. Creation is seller-scoped: a product is always owned by
   * the calling seller.
   */
  async addProduct({
    input,
    sellerId,
  }: {
    input: AddProductInput;
    sellerId?: string;
  }) {
    if (!sellerId) {
      throw new UnauthorizedException('Seller authentication required');
    }
    await assertMarketplaceSeller(this.prisma, sellerId);

    const product = await this.prisma.product.create({
      data: {
        ...input,
        name: input.name,
        sellerId,
        updatedAt: new Date(),
      },
      include: {
        productCategory: true,
      },
    });

    return product;
  }

  /**
   * Update an existing product. The owning seller may update; anyone else
   * must be a platform admin with MANAGE_PRODUCTS.
   */
  async updateProduct({
    input,
    sellerId,
    adminId,
  }: {
    input: UpdateProductInput;
    sellerId?: string;
    adminId?: string;
  }) {
    if (!sellerId && !adminId) {
      throw new UnauthorizedException('Authentication required');
    }

    const product = await this.prisma.product.findUnique({
      where: { id: input.id },
    });

    if (!product) {
      throw new NotFoundError(`Product with ID ${input.id} not found`);
    }

    await this.assertOwnerOrProductAdmin(
      product.sellerId,
      sellerId,
      adminId,
      'You do not have permission to update this product',
    );

    const { id, ...data } = input;
    const updatedProduct = await this.prisma.product.update({
      where: { id },
      data: {
        ...data,
        updatedAt: new Date(),
      },
      include: {
        productCategory: true,
      },
    });

    return updatedProduct;
  }

  /**
   * Delete a product owned by the calling seller. Returns its id as feedback.
   * Admins delete through `deleteProductByAdmin` instead.
   *
   * A soft delete (`deletedAt`, `isActive: false`), never a row delete (MKT-3):
   * P2P deals name their products in plain columns with no foreign key, so a
   * row delete left deals pointing at nothing and emptied both people's
   * Mis tratos. Orders and chats do have foreign keys, so a row delete failed
   * for those with a raw database error. Every list, the search index and the
   * public product page already leave soft-deleted rows out; deals, orders and
   * chats still show the product they were about.
   */
  async deleteProduct({ id, sellerId }: { id: number; sellerId?: string }) {
    if (!sellerId) {
      throw new UnauthorizedException('Authentication required');
    }

    const product = await this.prisma.product.findUnique({
      where: { id },
    });

    if (!product || product.deletedAt) {
      throw new NotFoundError(`Product with ID ${id} not found`);
    }

    if (product.sellerId !== sellerId) {
      throw new ForbiddenException(
        'You do not have permission to delete this product',
      );
    }

    await this.prisma.product.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false },
    });

    return id;
  }

  /**
   * Toggle product active status. The owning seller may toggle; anyone else
   * must be a platform admin with MANAGE_PRODUCTS.
   */
  async toggleProductActive({
    id,
    sellerId,
    adminId,
  }: {
    id: number;
    sellerId?: string;
    adminId?: string;
  }) {
    if (!sellerId && !adminId) {
      throw new UnauthorizedException('Authentication required');
    }

    const product = await this.prisma.product.findUnique({
      where: { id },
    });

    if (!product) {
      throw new NotFoundError(`Product with ID ${id} not found`);
    }

    await this.assertOwnerOrProductAdmin(
      product.sellerId,
      sellerId,
      adminId,
      'You do not have permission to modify this product',
    );

    const updatedProduct = await this.prisma.product.update({
      where: { id },
      data: {
        isActive: !product.isActive,
        updatedAt: new Date(),
      },
      include: {
        productCategory: true,
      },
    });

    return updatedProduct;
  }

  /**
   * Toggle the current seller's favorite mark on a product. Idempotent per
   * (product, seller): a second call removes the favorite. Returns the product
   * so the resolver can re-resolve `isLiked` for the caller. Favoriting requires
   * authentication.
   */
  async toggleProductLike({
    productId,
    sellerId,
  }: {
    productId: number;
    sellerId?: string;
  }) {
    if (!sellerId) {
      throw new UnauthorizedException('Authentication required');
    }

    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { productCategory: true },
    });

    if (!product || product.deletedAt) {
      throw new NotFoundError(`Product with ID ${productId} not found`);
    }

    // Toggle the like row and keep the denormalized `likesCount` counter in
    // sync. The count is recomputed from the like rows (not blindly ±1) so it
    // self-heals from any drift. Runs in a transaction so a row and its count
    // never diverge, and returns the updated product so the mutation's
    // `likesCount` is fresh (`isLiked` re-resolves per request via its loader).
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.marketplaceProductLike.findUnique({
        where: { productId_sellerId: { productId, sellerId } },
        select: { id: true },
      });

      if (existing) {
        await tx.marketplaceProductLike.delete({ where: { id: existing.id } });
      } else {
        await tx.marketplaceProductLike.create({
          data: { productId, sellerId },
        });
      }

      const likesCount = await tx.marketplaceProductLike.count({
        where: { productId },
      });

      return tx.product.update({
        where: { id: productId },
        data: { likesCount },
        include: { productCategory: true },
      });
    });
  }

  /**
   * Paginated list of the current seller's favorite products. Soft-deleted or
   * inactive products are excluded so "unavailable" favorites drop off
   * automatically. Most-recently favorited first.
   */
  async getMyFavorites({
    sellerId,
    page,
    pageSize,
  }: {
    sellerId?: string;
    page: number;
    pageSize: number;
  }) {
    if (!sellerId) {
      throw new UnauthorizedException('Authentication required');
    }

    const skip = (page - 1) * pageSize;
    const where = {
      sellerId,
      product: { isActive: true, deletedAt: null },
    };

    const [likes, totalCount] = await Promise.all([
      this.prisma.marketplaceProductLike.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
        include: { product: { include: { productCategory: true } } },
      }),
      this.prisma.marketplaceProductLike.count({ where }),
    ]);

    const products = likes.map((like) => like.product);
    return this.createPaginatedResponse(products, totalCount, page, pageSize);
  }

  /**
   * Allowed sort fields, keyed by their lowercase form so client casing
   * (createdAt, createdat, CREATED_AT stripped of underscores, etc.) cannot
   * produce a column Prisma does not know.
   */
  private static readonly SORTABLE_FIELDS: Record<
    string,
    keyof Prisma.ProductOrderByWithRelationInput
  > = {
    createdat: 'createdAt',
    price: 'price',
    name: 'name',
    condition: 'condition',
  };

  /**
   * Build Prisma orderBy clause from sort input. The id settles ties: without
   * it, one of two products at the same price could show on two pages and the
   * other on none.
   */
  private buildOrderBy(
    sort?: ProductSortInput,
  ): Prisma.ProductOrderByWithRelationInput[] {
    const field = sort?.field
      ? ProductsService.SORTABLE_FIELDS[
          sort.field.replace(/_/g, '').toLowerCase()
        ]
      : undefined;

    if (!field) {
      return [{ createdAt: 'desc' }, { id: 'desc' }];
    }

    const order = sort?.order?.toLowerCase() === 'asc' ? 'asc' : 'desc';
    return [{ [field]: order }, { id: 'desc' }];
  }

  /**
   * Create paginated response
   */
  private createPaginatedResponse<T>(
    items: T[],
    totalCount: number,
    page: number,
    pageSize: number,
  ) {
    const totalPages = Math.ceil(totalCount / pageSize);
    const hasNextPage = page < totalPages;
    const hasPreviousPage = page > 1;

    return {
      nodes: items,
      pageInfo: {
        currentPage: page,
        totalPages,
        totalCount,
        hasNextPage,
        hasPreviousPage,
        pageSize,
        startCursor: null,
        endCursor: null,
      },
    };
  }
  /**
   * Sellers whose primary address is in one of `countyIds` and who have a
   * product on sale, for the `countyIds` filter. Seller belongs to ekoru-users,
   * so it is read with raw SQL; joining Product keeps the list to sellers that
   * can actually match.
   */
  private async sellersInCounties(countyIds: number[]): Promise<string[]> {
    if (countyIds.length === 0) return [];
    const rows = await this.prisma.$queryRaw<{ sellerId: string }[]>`
      SELECT DISTINCT p."sellerId"
        FROM "Product" p
        JOIN "Seller" s ON s."id" = p."sellerId"
       WHERE s."countyId" IN (${Prisma.join(countyIds)})
         AND p."isActive" = true
         AND p."deletedAt" IS NULL
         AND p."soldAt" IS NULL`;
    return rows.map((r) => r.sellerId);
  }

  /** `buildWhereClause` for the public listings, resolving `countyIds` first. */
  private async listingWhere(
    filter?: ProductFilterInput,
    excludeSellerId?: string,
  ): Promise<Prisma.ProductWhereInput> {
    const nearSellerIds = filter?.countyIds
      ? await this.sellersInCounties(filter.countyIds)
      : undefined;
    return this.buildWhereClause(filter, excludeSellerId, nearSellerIds);
  }

  /**
   * Build Prisma where clause from filter input.
   *
   * When `excludeSellerId` is provided (the authenticated caller), that seller's
   * own products are hidden from browsing/search results — they remain visible
   * to the seller in their profile via getProductsBySeller.
   */
  private buildWhereClause(
    filter?: ProductFilterInput,
    excludeSellerId?: string,
    /** Only these sellers (`sellersInCounties`); undefined means anyone. */
    nearSellerIds?: string[],
  ): Prisma.ProductWhereInput {
    const where: Prisma.ProductWhereInput = {
      isActive: true,
      deletedAt: null,
      // Sold items leave the marketplace (they stay only in the seller profile).
      soldAt: null,
      // Hide items an accepted P2P deal is currently holding. Must be a
      // null-safe OR: a plain `NOT: { reservedUntil: { gt: now } }` drops every
      // row where reservedUntil IS NULL (SQL: NOT(NULL > now) is not TRUE), i.e.
      // it would hide *all* unreserved products. Null / past = available.
      OR: [{ reservedUntil: null }, { reservedUntil: { lte: new Date() } }],
    };

    if (excludeSellerId || nearSellerIds) {
      where.sellerId = {
        ...(excludeSellerId && { not: excludeSellerId }),
        ...(nearSellerIds && { in: nearSellerIds }),
      };
    }

    if (!filter) {
      return where;
    }

    if (filter.name) {
      where.name = {
        contains: filter.name,
        mode: 'insensitive',
      };
    }

    // One `price` key holds both bounds, so each branch has to merge into what
    // the other left behind. Assigning a fresh object here made `maxPrice`
    // drop the `gte` again, and a min+max range came back filtered by the max
    // alone.
    if (filter.minPrice !== undefined || filter.maxPrice !== undefined) {
      const price: Prisma.IntFilter = {};
      if (filter.minPrice !== undefined) price.gte = filter.minPrice;
      if (filter.maxPrice !== undefined) price.lte = filter.maxPrice;
      where.price = price;
    }

    if (filter.condition) {
      where.condition = filter.condition;
    }

    if (filter.isExchangeable !== undefined) {
      where.isExchangeable = filter.isExchangeable;
    }

    if (filter.badges && filter.badges.length > 0) {
      where.badges = {
        hasSome: filter.badges,
      };
    }

    return where;
  }
}
